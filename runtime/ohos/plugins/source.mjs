import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Readable, Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { createTarDecoder } from '../process/node_modules/modern-tar/dist/web/index.js';
import { ARCHIVE_LIMITS } from './archive.mjs';
import { registryError, secureUrl } from './registry.mjs';

const semver = createRequire(new URL('../../../package.json', import.meta.url))('semver');
const archiveExtension = /\.(?:tgz|tar\.gz)$/i;
const githubSegment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const releaseMetadataLimit = 4 * 1024 * 1024;

/**
 * Read a non-registry installation source: an HTTPS tarball URL, or a GitHub
 * repository / release-page link that resolves to one release asset.
 * Registry specs are parseRegistrySpec's job; anything else throws.
 */
export function parseArchiveSpec(raw) {
  if (typeof raw !== 'string' || !raw.trim().startsWith('https://')) throw registryError('Unsupported archive spec');
  const url = secureUrl(raw.trim());
  const segments = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'github.com') {
    if (segments.length === 5 && segments[2] === 'releases' && segments[3] === 'tag' &&
        githubSegment.test(segments[0]) && githubSegment.test(segments[1])) {
      return { type: 'github', owner: segments[0], repo: segments[1], tag: decodeURIComponent(segments[4]) };
    }
    if (segments.length === 2 && githubSegment.test(segments[0]) && githubSegment.test(segments[1])) {
      return { type: 'github', owner: segments[0], repo: segments[1].replace(/\.git$/i, '') };
    }
  }
  if (archiveExtension.test(url.pathname)) return { type: 'archive', url: url.href };
  throw registryError('Unsupported archive spec');
}

async function readJsonBody(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw registryError('GitHub returned an empty body');
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > releaseMetadataLimit) throw registryError('GitHub release metadata exceeds 4 MiB');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Resolve a parsed archive source to the concrete .tgz URL to download. */
export async function resolveArchiveSource(source, { fetchImpl = globalThis.fetch, signal, timeoutMs = 30000 } = {}) {
  if (source.type === 'archive') return { url: source.url };
  const endpoint = source.tag === undefined
    ? `https://api.github.com/repos/${source.owner}/${source.repo}/releases/latest`
    : `https://api.github.com/repos/${source.owner}/${source.repo}/releases/tags/${encodeURIComponent(source.tag)}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetchImpl(endpoint, { signal: requestSignal, redirect: 'manual',
      headers: { accept: 'application/vnd.github+json' } });
  } catch (error) {
    requestSignal.throwIfAborted();
    throw registryError('GitHub release lookup failed', 'ERR_PNPM_META_FETCH_FAIL');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw registryError(response.status === 404
      ? `GitHub repository or release not found: ${source.owner}/${source.repo}`
      : `GitHub release lookup failed (HTTP ${response.status})`, 'ERR_PNPM_META_FETCH_FAIL');
  }
  let release;
  try { release = await readJsonBody(response, requestSignal); }
  catch (error) {
    requestSignal.throwIfAborted();
    if (error.code) throw error;
    throw registryError('GitHub returned invalid release metadata');
  }
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const candidates = assets.filter(asset => typeof asset?.name === 'string' &&
    archiveExtension.test(asset.name) && typeof asset.browser_download_url === 'string');
  const preferred = candidates.find(asset => asset.name === `${source.repo}.tgz` ||
    asset.name === `${source.repo}.tar.gz`);
  const chosen = preferred ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!chosen) {
    throw registryError(candidates.length === 0
      ? `${source.owner}/${source.repo} release has no installable .tgz asset`
      : `${source.owner}/${source.repo} release has multiple .tgz assets (${candidates.map(asset => asset.name).join(', ')}); use a direct asset link`);
  }
  return { url: secureUrl(chosen.browser_download_url).href };
}

/** Read only package/package.json out of a downloaded archive, bounded by the manifest limit. */
export async function readArchiveManifest(archivePath, signal) {
  signal?.throwIfAborted();
  const file = await open(archivePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  let input, pipe, manifest;
  try {
    const decoder = createTarDecoder({ strict: true });
    let expanded = 0;
    const counter = new Transform({ transform(chunk, encoding, callback) {
      expanded += chunk.length;
      callback(expanded > ARCHIVE_LIMITS.expandedBytes
        ? registryError('Plugin archive exceeds installation byte limit') : null, chunk);
    } });
    input = file.createReadStream({ start: 0, autoClose: false, signal: controller.signal });
    const gunzip = createGunzip();
    input.on('error', error => gunzip.destroy(error));
    gunzip.on('error', error => counter.destroy(error));
    counter.on('error', () => { input.destroy(); gunzip.destroy(); });
    pipe = Readable.toWeb(input.pipe(gunzip).pipe(counter)).pipeTo(decoder.writable,
      { signal: controller.signal }).catch(() => {});
    for await (const { header, body } of decoder.readable) {
      signal?.throwIfAborted();
      if (header.name !== 'package/package.json' || header.type !== 'file') {
        for await (const chunk of body) { void chunk; }
        continue;
      }
      if (!Number.isSafeInteger(header.size) || header.size < 0 || header.size > ARCHIVE_LIMITS.manifestBytes)
        throw registryError('Plugin archive manifest exceeds installation limit');
      const chunks = [];
      let written = 0;
      for await (const chunk of body) {
        written += chunk.length;
        if (written > header.size) throw registryError('Plugin archive manifest length mismatch');
        chunks.push(Buffer.from(chunk));
      }
      if (written !== header.size) throw registryError('Plugin archive manifest is truncated');
      manifest = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
      break;
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
        typeof manifest.name !== 'string' || typeof manifest.version !== 'string')
      throw registryError('Plugin archive has no readable package.json');
    return manifest;
  } finally {
    controller.abort();
    input?.destroy();
    await pipe;
    signal?.removeEventListener('abort', abort);
    await file.close();
  }
}

function compatiblePlatform(manifest) {
  for (const [field, current] of [['os', 'openharmony'], ['cpu', 'arm64']]) {
    if (manifest[field] === undefined) continue;
    const values = manifest[field];
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string'))
      throw registryError(`${manifest.name}: invalid ${field}`);
    if (values.includes('!' + current)) return false;
    const positive = values.filter(value => !value.startsWith('!'));
    if (positive.length && !positive.includes(current) && !positive.includes('any')) return false;
  }
  return true;
}

function hostEdge(name, range, hostPackages, declarer) {
  if (typeof range !== 'string' || !semver.validRange(range))
    throw registryError(`${declarer}: unsupported host dependency range`);
  const host = hostPackages.get(name);
  if (!host) return;
  if (!semver.satisfies(host.version, range, { includePrerelease: true }))
    throw registryError(`${declarer}: incompatible host version ${host.version}`);
  return { type: 'host', name, version: host.version, packageDir: host.packageDir,
    ...(host.declarer === undefined ? {} : { declarer: host.declarer }) };
}

/**
 * An archive install is a single self-contained node: every runtime dependency
 * must be satisfied by the host installation, because this backend never mixes
 * an archive root with registry-resolved dependencies.
 */
export function checkArchiveManifest(manifest, hostPackages = new Map()) {
  if (!compatiblePlatform(manifest)) throw registryError(`${manifest.name}: incompatible OHOS arm64 platform`);
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const dependencies = {}, peers = {}, omitted = {};
  const peerMeta = object(manifest.peerDependenciesMeta) ? manifest.peerDependenciesMeta : {};
  for (const [name, range] of Object.entries(object(manifest.peerDependencies) ? manifest.peerDependencies : {})) {
    const edge = hostEdge(name, range, hostPackages, manifest.name);
    if (edge) Object.defineProperty(peers, name, { value: edge, enumerable: true });
    else if (peerMeta[name]?.optional === true) Object.defineProperty(omitted, name, {
      value: 'missing optional peer', enumerable: true });
    else throw registryError(`${manifest.name}: unsupported non-host peer ${name}`);
  }
  const declared = { ...(object(manifest.dependencies) ? manifest.dependencies : {}),
    ...(object(manifest.optionalDependencies) ? manifest.optionalDependencies : {}) };
  for (const [name, range] of Object.entries(declared)) {
    if (Object.hasOwn(peers, name)) continue;
    const edge = typeof range === 'string' ? hostEdge(name, range, hostPackages, manifest.name) : undefined;
    if (edge) Object.defineProperty(dependencies, name, { value: edge, enumerable: true });
    else throw registryError(`${manifest.name}: dependency ${name} is not bundled in the archive and cannot be resolved on this host`);
  }
  return { dependencies, peers, omitted };
}
