import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { mkdtemp, mkdir, writeFile, readFile, rm, readlink, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { installPluginResolution } from '../../ohos/plugins/resolution.mjs';
installPluginResolution();
import { beginTransaction } from '../../ohos/plugins/store.mjs';
import { runProfileOperation } from '../../ohos/plugins/installer.mjs';

const prefix = resolve(process.env.DSH_PREFIX);
const { Context } = await import(pathToFileURL(join(prefix, 'node_modules/@deepseek-ai/cordis/lib/index.js')));
const { PluginPackages, createRuntimeResolution, loadProfileDirectory } = await import(pathToFileURL(join(prefix, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')));

function tar(files) {
  return gzipSync(Buffer.concat([...Object.entries(files).flatMap(([name, text]) => {
    const body = Buffer.from(text), header = Buffer.alloc(512);
    header.write('package/' + name);
    for (const [off, len, value] of [[100, 8, 0o600], [108, 8, 0], [116, 8, 0], [124, 12, body.length], [136, 12, 0]])
      header.write(value.toString(8).padStart(len - 1, '0') + '\0', off, len);
    header.fill(32, 148, 156); header.write('0', 156); header.write('ustar\0', 257); header.write('00', 263);
    header.write(header.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148, 8);
    return [header, body, Buffer.alloc((512 - body.length % 512) % 512)];
  }), Buffer.alloc(1024)]));
}
function packages(definitions) {
  const manifests = {}, archives = {};
  for (const [name, versions] of Object.entries(definitions)) {
    manifests[name] = {};
    for (const [version, value] of Object.entries(versions)) {
      const manifest = { name, version, ...value.manifest };
      const bytes = tar({ 'package.json': JSON.stringify(value.archiveManifest ?? manifest), ...value.files });
      const url = `https://tar.example/${encodeURIComponent(name)}-${version}.tgz`;
      archives[url] = bytes;
      manifests[name][version] = { ...manifest, dist: { tarball: url,
        integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') } };
    }
  }
  return async url => {
    if (archives[url]) return new Response(archives[url]);
    const name = decodeURIComponent(new URL(url).pathname.slice(1));
    if (!manifests[name]) return new Response('', { status: 404 });
    return new Response(JSON.stringify({ name, versions: manifests[name], 'dist-tags': { latest: Object.keys(manifests[name]).at(-1) } }));
  };
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ohos-installer-'));
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'profile', dependencies: {} }));
  const installAnchor = join(prefix, 'node_modules/@deepseek-ai/dsh/package.json');
  const resolution = await createRuntimeResolution({ installAnchor, home: dir,
    profile: loadProfileDirectory('dsh', dir, installAnchor) });
  await ctx.plugin(PluginPackages, { resolution });
  return dir;
}
async function selected(dir, name = 'root') {
  const active = JSON.parse(await readFile(join(dir, '.plugin-manager/ohos/active.json')));
  return join(dir, '.plugin-manager/ohos/generations', active.packages[name]);
}
const opts = fetchImpl => ({ fetchImpl, outputBytes: 8192, lookupTimeoutMs: 1000 });

test('installs actual archives, pins conflicts and resolves locked dependencies through Node without links', async t => {
  const dir = await fixture(t);
  const fetchImpl = packages({ root: { '1.0.0': { manifest: { dependencies: { a: '1', b: '2' } },
    files: { 'index.js': "module.exports = [require('a'), require('b')];" } } },
    a: { '1.0.0': { manifest: { dependencies: { b: '1' } }, files: { 'index.js': "module.exports = require('b');" } } },
    b: { '1.0.0': { files: { 'index.js': 'module.exports = 1;' } }, '2.0.0': { files: { 'index.js': 'module.exports = 2;' } } } });
  const tx = beginTransaction(dir);
  const result = await runProfileOperation({ dir }, ['add', 'root@1'], opts(fetchImpl));
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(typeof result.logPath, 'string');
  assert.deepEqual(createRequire(join(dir, 'package.json'))('root'), [1, 2]);
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies.root, '1.0.0');
  tx.finish(true);
  const target = await selected(dir);
  const lock = JSON.parse(await readFile(join(target, '../../..', 'lock.json')));
  assert.equal(lock.nodes.length, 4);
});

test('update rollback preserves the old physical tree and manifest; remove retains generation', async t => {
  const dir = await fixture(t);
  const fetchImpl = packages({ root: { '1.0.0': { files: { 'index.js': 'module.exports = 1;' } },
    '2.0.0': { files: { 'index.js': 'module.exports = 2;' } } } });
  let tx = beginTransaction(dir);
  assert.equal((await runProfileOperation({ dir }, ['add', 'root@1'], opts(fetchImpl))).exitCode, 0); tx.finish(true);
  const original = await selected(dir);
  tx = beginTransaction(dir);
  assert.equal((await runProfileOperation({ dir }, ['add', 'root@2'], opts(fetchImpl))).exitCode, 0);
  assert.notEqual(await selected(dir), original);
  tx.finish(false);
  assert.equal(await selected(dir), original);
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies.root, '1.0.0');
  tx = beginTransaction(dir);
  assert.equal((await runProfileOperation({ dir }, ['remove', 'root'], opts(fetchImpl))).exitCode, 0); tx.finish(true);
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies.root, undefined);
  assert.match(await readFile(join(original, 'index.js'), 'utf8'), /1/);
});

test('archive metadata drift and SRI errors do not publish or leave generation debris', async t => {
  const dir = await fixture(t);
  const fetchImpl = packages({ root: { '1.0.0': { archiveManifest: { name: 'root', version: '1.0.0', dependencies: { hidden: '1' } } } } });
  const tx = beginTransaction(dir);
  const result = await runProfileOperation({ dir }, ['add', 'root'], opts(fetchImpl));
  assert.equal(result.exitCode, 1); assert.match(result.output, /manifest/);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies, {});
  assert.deepEqual(await readdir(join(dir, '.plugin-manager/ohos/generations')), []);
  tx.finish(false);
});

test('non-managed removal and cancellation fail with a real diagnostic file', async t => {
  const dir = await fixture(t);
  await mkdir(join(dir, 'node_modules/root'), { recursive: true });
  await writeFile(join(dir, 'node_modules/root/keep'), 'keep');
  let tx = beginTransaction(dir);
  let result = await runProfileOperation({ dir }, ['remove', 'root'], opts(packages({})));
  assert.equal(result.exitCode, 1); assert.equal(await readFile(join(dir, 'node_modules/root/keep'), 'utf8'), 'keep');
  assert.match(await readFile(result.logPath, 'utf8'), /OHOS_PLUGIN_STORE/); tx.finish(false);
  tx = beginTransaction(dir);
  const abort = new AbortController(); abort.abort();
  result = await runProfileOperation({ dir }, ['add', 'root'], { ...opts(packages({})), signal: abort.signal });
  assert.equal(result.exitCode, 1); assert.equal(typeof await readFile(result.logPath, 'utf8'), 'string'); tx.finish(false);
});

test('host peer imports the same singleton while a normal host-named dependency remains private', async t => {
  const dir = await fixture(t), host = join(dir, 'host-core/node_modules/core');
  await mkdir(host, { recursive: true }); await writeFile(join(host, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0' }));
  await writeFile(join(host, 'index.js'), 'module.exports = { singleton: true };');
  const fetchImpl = packages({ root: { '1.0.0': { manifest: { peerDependencies: { core: '^1' }, dependencies: { helper: '1' } },
    files: { 'index.js': "module.exports = { core: require('core'), helper: require('helper') };" } } },
    helper: { '1.0.0': { files: { 'index.js': 'module.exports = 1;' } } } });
  const hostPackages = new Map([['core', { version: '1.0.0', packageDir: host }],
    ['helper', { version: '2.0.0', packageDir: '/unused-host-helper' }]]);
  const tx = beginTransaction(dir);
  const result = await runProfileOperation({ dir }, ['add', 'root', '--registry=https://registry.example'], { ...opts(fetchImpl), hostPackages });
  assert.equal(result.exitCode, 0, result.output);
  const require = createRequire(join(dir, 'package.json'));
  assert.equal(require('root').core, require(host)); assert.equal(require('root').helper, 1);
  tx.finish(true);
});

function archiveFetch(definition, { redirect = false } = {}) {
  const manifest = { name: definition.name, version: definition.version, ...definition.manifest };
  const bytes = tar({ 'package.json': JSON.stringify(manifest), ...definition.files });
  const asset = `https://github.com/o/${definition.name}/releases/download/v${definition.version}/${definition.name}.tgz`;
  const release = { assets: [
    { name: `other-${definition.version}.tgz`, browser_download_url: 'https://github.com/o/x/releases/download/v1/other.tgz' },
    { name: `${definition.name}.tgz`, browser_download_url: asset }] };
  return async url => {
    if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify(release));
    if (url === asset) {
      if (redirect) return new Response(null, { status: 302, headers: { location: 'https://objects.example/pkg.tgz?sig=1' } });
      return new Response(bytes);
    }
    if (url.startsWith('https://objects.example/')) return new Response(bytes);
    return new Response('', { status: 404 });
  };
}

test('installs a self-contained archive from a direct tarball URL and resolves its host peer', async t => {
  const dir = await fixture(t), host = join(dir, 'host-core/node_modules/core');
  await mkdir(host, { recursive: true }); await writeFile(join(host, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0' }));
  await writeFile(join(host, 'index.js'), 'module.exports = { singleton: true };');
  const fetchImpl = archiveFetch({ name: 'root', version: '1.0.0',
    manifest: { peerDependencies: { core: '^1' } },
    files: { 'index.js': "module.exports = require('core');" } }, { redirect: true });
  const hostPackages = new Map([['core', { version: '1.0.0', packageDir: host }]]);
  const tx = beginTransaction(dir);
  const result = await runProfileOperation({ dir },
    ['add', 'https://github.com/o/root/releases/download/v1.0.0/root.tgz'], { ...opts(fetchImpl), hostPackages });
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies.root, '1.0.0');
  tx.finish(true);
  const target = await selected(dir);
  const lock = JSON.parse(await readFile(join(target, '../../..', 'lock.json')));
  assert.equal(lock.nodes.length, 1);
  assert.equal(lock.nodes[0].resolved, 'https://github.com/o/root/releases/download/v1.0.0/root.tgz');
  assert.equal(lock.nodes[0].peers.core.type, 'host');
  assert.equal(lock.nodes[0].peers.core.version, '1.0.0');
  assert.match(await readFile(join(target, 'index.js'), 'utf8'), /require\('core'\)/);
});

test('installs an archive through a GitHub release page link', async t => {
  const dir = await fixture(t);
  const fetchImpl = archiveFetch({ name: 'root', version: '2.0.0',
    files: { 'index.js': 'module.exports = 2;' } });
  const tx = beginTransaction(dir);
  const result = await runProfileOperation({ dir },
    ['add', 'https://github.com/o/root/releases/tag/v2.0.0', '--save-exact'], opts(fetchImpl));
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies.root, '2.0.0');
  tx.finish(true);
});

test('archive with an unbundled dependency is refused without publishing', async t => {
  const dir = await fixture(t);
  const fetchImpl = archiveFetch({ name: 'root', version: '1.0.0',
    manifest: { dependencies: { leftpad: '1.0.0' } }, files: { 'index.js': 'module.exports = 1;' } });
  const tx = beginTransaction(dir);
  const result = await runProfileOperation({ dir },
    ['add', 'https://github.com/o/root/releases/download/v1.0.0/root.tgz'], opts(fetchImpl));
  assert.equal(result.exitCode, 1); assert.match(result.output, /not bundled/);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies, {});
  assert.deepEqual(await readdir(join(dir, '.plugin-manager/ohos/generations')), []);
  tx.finish(false);
});

function tarTree(prefix, files) {
  return gzipSync(Buffer.concat([...Object.entries(files).flatMap(([name, text]) => {
    const body = Buffer.from(text), header = Buffer.alloc(512);
    header.write(prefix + name);
    for (const [off, len, value] of [[100, 8, 0o600], [108, 8, 0], [116, 8, 0], [124, 12, body.length], [136, 12, 0]])
      header.write(value.toString(8).padStart(len - 1, '0') + '\0', off, len);
    header.fill(32, 148, 156); header.write('0', 156); header.write('ustar\0', 257); header.write('00', 263);
    header.write(header.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148, 8);
    return [header, body, Buffer.alloc((512 - body.length % 512) % 512)];
  }), Buffer.alloc(1024)]));
}

async function gitFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ohos-git-installer-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'profile', dependencies: {} }));
  return dir;
}

const spicySpec = 'git+https://github.com/kingcharleslzy-ai/DSH-Spicy.git#009a159b2dd6feb8e1e8cdbd36d82d55adb6a56f';
const spicyAsset = 'https://github.com/kingcharleslzy-ai/DSH-Spicy/releases/download/v3.1.3/dsh-qwen-studio-3.1.3.tgz';

function spicyFetch() {
  const manifest = { name: 'dsh-qwen-studio', version: '3.1.3', main: 'lib/index.js',
    dsh: { bundle: { patch: 'cordis.patch.yml' } } };
  const bytes = tar({ 'package.json': JSON.stringify(manifest),
    'lib/index.js': 'module.exports = 3;', 'cordis.patch.yml': '[]\n' });
  const asset = name => ({ name, browser_download_url:
    `https://github.com/kingcharleslzy-ai/DSH-Spicy/releases/download/v3.1.3/${name}` });
  return async url => {
    if (url.endsWith('/git/matching-refs/tags?per_page=100')) return new Response(JSON.stringify([
      { ref: 'refs/tags/v3.1.3', object: { sha: 'b'.repeat(40), type: 'tag' } }]));
    if (url.endsWith(`/git/tags/${'b'.repeat(40)}`)) return new Response(JSON.stringify(
      { object: { sha: '009a159b2dd6feb8e1e8cdbd36d82d55adb6a56f', type: 'commit' } }));
    if (url.endsWith('/releases/tags/v3.1.3')) return new Response(JSON.stringify(
      { tag_name: 'v3.1.3', assets: [asset('dsh-qwen-studio.tgz'), asset('dsh-qwen-studio-3.1.3.tgz')] }));
    if (url.includes('/contents/package.json')) return new Response(JSON.stringify(
      { content: Buffer.from(JSON.stringify({ name: 'dsh-qwen-studio', version: '3.1.3' })).toString('base64') }));
    if (url === spicyAsset) return new Response(bytes);
    return new Response('', { status: 404 });
  };
}

test('installs a git+https GitHub spec through the release matching its pinned commit', async t => {
  const dir = await gitFixture(t);
  const tx = beginTransaction(dir);
  const result = await runProfileOperation({ dir }, ['add', spicySpec, '--save-exact'],
    { ...opts(spicyFetch()), hostPackages: new Map() });
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies['dsh-qwen-studio'], '3.1.3');
  tx.finish(true);
  const target = await selected(dir, 'dsh-qwen-studio');
  assert.match(await readFile(join(target, 'lib/index.js'), 'utf8'), /3/);
  const lock = JSON.parse(await readFile(join(target, '../../..', 'lock.json')));
  assert.equal(lock.nodes[0].resolved, spicyAsset);
});

function codeloadFetch(manifest, files) {
  const bytes = tarTree('r-1.2.0/', { 'package.json': JSON.stringify(manifest), ...files });
  return async url => {
    if (url === 'https://codeload.github.com/o/r/tar.gz/v1.2.0') return new Response(bytes);
    return new Response('', { status: 404 });
  };
}

test('installs a git+https spec from the codeload source tree when no release matches', async t => {
  const dir = await gitFixture(t), host = join(dir, 'host-core/node_modules/core');
  await mkdir(host, { recursive: true });
  await writeFile(join(host, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0' }));
  await writeFile(join(host, 'index.js'), 'module.exports = { singleton: true };');
  const fetchImpl = codeloadFetch(
    { name: 'r', version: '1.2.0', main: 'lib/main.js', peerDependencies: { core: '^1' } },
    { 'lib/main.js': "module.exports = require('core');" });
  const hostPackages = new Map([['core', { version: '1.0.0', packageDir: host }]]);
  const tx = beginTransaction(dir);
  const result = await runProfileOperation({ dir }, ['add', 'git+https://github.com/o/r.git#v1.2.0'],
    { ...opts(fetchImpl), hostPackages });
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies.r, '1.2.0');
  tx.finish(true);
  const target = await selected(dir, 'r');
  assert.match(await readFile(join(target, 'lib/main.js'), 'utf8'), /require\('core'\)/);
  const lock = JSON.parse(await readFile(join(target, '../../..', 'lock.json')));
  assert.equal(lock.nodes[0].resolved, 'https://codeload.github.com/o/r/tar.gz/v1.2.0');
  assert.equal(lock.nodes[0].peers.core.type, 'host');
});

test('refuses a git source tree that needs install scripts or unbundled dependencies', async t => {
  const dir = await gitFixture(t);
  for (const [manifest, pattern] of [
    [{ name: 'r', version: '1.2.0', main: 'lib/main.js', scripts: { install: 'node build.js' } }, /install scripts/],
    [{ name: 'r', version: '1.2.0', main: 'lib/main.js', dependencies: { nope: '1' } }, /not bundled/],
    [{ name: 'r', version: '1.2.0', main: 'lib/missing.js' }, /not present in the source tree/],
  ]) {
    const tx = beginTransaction(dir);
    const result = await runProfileOperation({ dir }, ['add', 'git+https://github.com/o/r.git#v1.2.0'],
      { ...opts(codeloadFetch(manifest, { 'lib/main.js': 'module.exports = 1;' })), hostPackages: new Map() });
    assert.equal(result.exitCode, 1, JSON.stringify(manifest));
    assert.match(result.output, pattern);
    tx.finish(false);
  }
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies, {});
  assert.deepEqual(await readdir(join(dir, '.plugin-manager/ohos/generations')), []);
});

test('tampered download and cancellation mid-download restore the entire attempt', async t => {
  const dir = await fixture(t);
  const original = packages({ root: { '1.0.0': { files: { 'index.js': 'module.exports = 1;' } } } });
  for (const mode of ['tamper', 'cancel']) {
    const abort = new AbortController();
    const fetchImpl = async (url, options) => {
      const response = await original(url, options);
      if (!url.startsWith('https://tar.example')) return response;
      if (mode === 'cancel') { abort.abort(); return response; }
      return new Response(Buffer.from('tampered bytes'));
    };
    const tx = beginTransaction(dir);
    const result = await runProfileOperation({ dir }, ['add', 'root'], { ...opts(fetchImpl), signal: abort.signal });
    assert.equal(result.exitCode, 1);
    if (mode === 'tamper') assert.match(result.output, /INTEGRITY/);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies, {});
    assert.deepEqual(await readdir(join(dir, '.plugin-manager/ohos/generations')), []);
    tx.finish(false);
  }
});
