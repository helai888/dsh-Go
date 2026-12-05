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

/**
 * Parse a hosted git spec for a GitHub repository:
 * `git+https://github.com/<owner>/<repo>[.git][#<ref>]`, where the ref is a
 * commit SHA, a tag or a branch. Other git transports and hosts stay refused:
 * this backend never clones, it translates the spec to an archive at install
 * time (see resolveGitSource).
 */
export function parseGitSpec(raw) {
  if (typeof raw !== 'string') throw registryError('Unsupported git spec');
  const match = /^git\+https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)(?:#([\s\S]+))?$/i.exec(raw.trim());
  if (!match) throw registryError('Unsupported git spec');
  let repo = match[2].replace(/\/+$/, '');
  if (/\.git$/i.test(repo)) repo = repo.slice(0, -4);
  const ref = match[3] === undefined ? undefined : decodeURIComponent(match[3]);
  if (!githubSegment.test(match[1]) || !githubSegment.test(repo) ||
      ref !== undefined && (ref === '' || ref.includes('\0')))
    throw registryError('Unsupported git spec');
  return { type: 'git', owner: match[1], repo, ...(ref === undefined ? {} : { ref }) };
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

async function githubApi(path, { fetchImpl = globalThis.fetch, signal, timeoutMs = 30000 } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetchImpl(`https://api.github.com${path}`, { signal: requestSignal, redirect: 'manual',
      headers: { accept: 'application/vnd.github+json' } });
  } catch (error) {
    requestSignal.throwIfAborted();
    throw registryError('GitHub lookup failed', 'ERR_PNPM_META_FETCH_FAIL');
  }
  if (!response.ok) {
    const status = response.status;
    await response.body?.cancel();
    return { status, json: undefined };
  }
  try { return { status: response.status, json: await readJsonBody(response, requestSignal) }; }
  catch (error) {
    requestSignal.throwIfAborted();
    if (error.code) throw error;
    throw registryError('GitHub returned invalid metadata');
  }
}

/** The tag whose target commit is [sha], or undefined when no tag points at it. */
async function tagForCommit(api, base, sha) {
  const refs = await api(`${base}/git/matching-refs/tags?per_page=100`);
  if (refs.status !== 200 || !Array.isArray(refs.json)) return undefined;
  for (const entry of refs.json) {
    const object = entry?.object;
    if (typeof entry?.ref !== 'string' || !entry.ref.startsWith('refs/tags/') ||
        typeof object?.sha !== 'string') continue;
    let commit = object.type === 'commit' ? object.sha : undefined;
    if (commit === undefined && object.type === 'tag') {
      const deref = await api(`${base}/git/tags/${object.sha}`);
      if (deref.status === 200 && deref.json?.object?.type === 'commit') commit = deref.json.object.sha;
    }
    if (typeof commit === 'string' && commit.toLowerCase() === sha)
      return entry.ref.slice('refs/tags/'.length);
  }
  return undefined;
}

/**
 * Translate a parsed git spec into a downloadable archive. Preferred: the
 * .tgz asset of the release for the spec's ref (a SHA ref is matched to a tag
 * through the git refs API). Fallback: the codeload source archive for the
 * ref, which the installer only accepts when the tree runs as-is.
 */
export async function resolveGitSource(source, { fetchImpl = globalThis.fetch, signal, timeoutMs = 30000 } = {}) {
  const api = path => githubApi(path, { fetchImpl, signal, timeoutMs });
  const base = `/repos/${source.owner}/${source.repo}`;
  let tag;
  if (source.ref !== undefined && /^[0-9a-f]{40}$/i.test(source.ref)) {
    tag = await tagForCommit(api, base, source.ref.toLowerCase());
  } else if (source.ref !== undefined) {
    tag = source.ref;
  }
  let release;
  if (tag !== undefined) {
    const found = await api(`${base}/releases/tags/${encodeURIComponent(tag)}`);
    if (found.status === 200) release = found.json;
    else if (found.status !== 404)
      throw registryError(`GitHub release lookup failed (HTTP ${found.status})`, 'ERR_PNPM_META_FETCH_FAIL');
  } else if (source.ref === undefined) {
    const found = await api(`${base}/releases/latest`);
    if (found.status === 200) { release = found.json; tag = release?.tag_name; }
    else if (found.status !== 404)
      throw registryError(`GitHub release lookup failed (HTTP ${found.status})`, 'ERR_PNPM_META_FETCH_FAIL');
  }
  if (release) {
    let name, version;
    const manifest = await api(`${base}/contents/package.json?ref=${encodeURIComponent(tag)}`);
    if (manifest.status === 200 && typeof manifest.json?.content === 'string') {
      try {
        const parsed = JSON.parse(Buffer.from(manifest.json.content, 'base64').toString('utf8'));
        if (typeof parsed?.name === 'string') name = parsed.name;
        if (typeof parsed?.version === 'string') version = parsed.version;
      } catch { /* The asset preference falls back to the tag and repo name. */ }
    }
    version ??= typeof tag === 'string' ? tag.replace(/^v/, '') : undefined;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const candidates = assets.filter(asset => typeof asset?.name === 'string' &&
      archiveExtension.test(asset.name) && typeof asset.browser_download_url === 'string');
    const preferences = [
      name !== undefined && version !== undefined && `${name}-${version}.tgz`,
      name !== undefined && `${name}.tgz`,
      version !== undefined && `${source.repo}-${version}.tgz`,
      `${source.repo}.tgz`,
      name !== undefined && version !== undefined && `${name}-${version}.tar.gz`,
      name !== undefined && `${name}.tar.gz`,
      `${source.repo}.tar.gz`,
    ].filter(value => typeof value === 'string');
    const chosen = preferences.map(preferred => candidates.find(asset => asset.name === preferred)).find(Boolean) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    if (!chosen) {
      throw registryError(candidates.length === 0
        ? `${source.owner}/${source.repo} release ${tag} has no installable .tgz asset`
        : `${source.owner}/${source.repo} release ${tag} has multiple .tgz assets (${candidates.map(asset => asset.name).join(', ')}); use a direct asset link`);
    }
    return { url: secureUrl(chosen.browser_download_url).href, via: 'release' };
  }
  let ref = source.ref;
  if (ref === undefined) {
    const repoInfo = await api(base);
    if (repoInfo.status !== 200 || typeof repoInfo.json?.default_branch !== 'string')
      throw registryError(`${source.owner}/${source.repo} has no release to install and its default branch could not be read`);
    ref = repoInfo.json.default_branch;
  }
  return { url: `https://codeload.github.com/${source.owner}/${source.repo}/tar.gz/${encodeURIComponent(ref)}`,
    via: 'codeload', ref };
}

/** Read only package/package.json out of a downloaded archive, bounded by the manifest limit. */
export async function readArchiveManifest(archivePath, signal, rootPrefix = 'package') {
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
      if (header.name !== `${rootPrefix}/package.json` || header.type !== 'file') {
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

/**
 * Scan a codeload source archive: every entry must live under one top-level
 * directory. Returns that directory, the parsed package.json at its root and
 * the set of file paths relative to it.
 */
export async function readSourceTree(archivePath, signal) {
  signal?.throwIfAborted();
  const file = await open(archivePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  let input, pipe, top, manifest;
  const files = new Set();
  try {
    const decoder = createTarDecoder({ strict: true });
    let expanded = 0, count = 0;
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
      if (++count > ARCHIVE_LIMITS.entries) throw registryError('Plugin archive exceeds installation entry limit');
      const slash = header.name.indexOf('/');
      if (slash <= 0) throw registryError('Plugin source archive has no top-level directory');
      const segment = header.name.slice(0, slash);
      if (top === undefined) top = segment;
      else if (segment !== top) throw registryError('Plugin source archive has multiple top-level directories');
      const relative = header.name.slice(slash + 1);
      if (header.type !== 'file') {
        for await (const chunk of body) { void chunk; }
        continue;
      }
      if (relative !== '') files.add(relative);
      if (relative !== 'package.json') {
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
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
        typeof manifest.name !== 'string' || typeof manifest.version !== 'string')
      throw registryError('Plugin source archive has no readable package.json');
    return { top, manifest, files };
  } finally {
    controller.abort();
    input?.destroy();
    await pipe;
    signal?.removeEventListener('abort', abort);
    await file.close();
  }
}

function sourceEntryPoint(manifest, files) {
  const clean = value => {
    if (typeof value !== 'string' || value === '') return undefined;
    const path = value.replace(/^\.\//, '');
    return path === '' || path.split('/').includes('..') ? undefined : path;
  };
  const fromExports = value => {
    const direct = clean(value);
    if (direct) return direct;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of ['import', 'require', 'node', 'default']) {
        const found = fromExports(value[key]);
        if (found) return found;
      }
    }
    return undefined;
  };
  const exported = manifest.exports !== null && typeof manifest.exports === 'object' && !Array.isArray(manifest.exports) &&
      Object.hasOwn(manifest.exports, '.') ? manifest.exports['.'] : manifest.exports;
  return fromExports(exported) ?? clean(manifest.main) ?? (files.has('index.js') ? 'index.js' : undefined);
}

/**
 * A source tree installs only when it runs exactly as committed: its entry
 * file is present, no install lifecycle scripts are declared, and every
 * dependency resolves to the host (checkArchiveManifest's rule).
 */
export function checkSourceTree(tree, hostPackages = new Map()) {
  const { manifest, files } = tree;
  const entry = sourceEntryPoint(manifest, files);
  if (entry === undefined)
    throw registryError(`${manifest.name}: source tree declares no readable entry point (main/exports)`);
  if (!files.has(entry))
    throw registryError(`${manifest.name}: entry ${entry} is not present in the source tree at this ref`);
  const scripts = manifest.scripts;
  if (scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts) &&
      ['preinstall', 'install', 'postinstall'].some(key => Object.hasOwn(scripts, key)))
    throw registryError(`${manifest.name}: source tree needs install scripts, which this host does not run; use its release archive instead`);
  return checkArchiveManifest(manifest, hostPackages);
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
