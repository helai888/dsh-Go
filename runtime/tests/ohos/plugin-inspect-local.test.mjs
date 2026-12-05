import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, name } from './plugin-package-harness.mjs';
import { beginTransaction } from '../../ohos/plugins/store.mjs';
import { runProfileOperation } from '../../ohos/plugins/installer.mjs';
import { tarFile } from './plugin-package-fixture.mjs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

// The plugin pages call inspect() for every row they render and
// listVersions() for every installed registry package. On this host both
// must be pure local verdicts: any backend fetch here is a page-load stall
// (each registry attempt can burn the whole inspect timeout). Network
// resolution belongs to the install/update operations only.
test('inspect and listVersions answer locally with zero backend fetches', { timeout: 30000 }, async t => {
  let fetches = 0;
  const countingFetch = async () => { fetches += 1; throw new Error('network must not be touched'); };
  const f = await fixture(t, {}, { network: { createFetch: () => countingFetch } });
  const { manager, invoke } = f;

  for (const [spec, kind] of [
    [name + '@1.0.0', 'registry'],
    [name, 'registry'],
    ['git+https://github.com/kingcharleslzy-ai/DSH-Spicy.git#009a159b2dd6feb8e1e8cdbd36d82d55adb6a56f', 'git'],
    ['https://github.com/ADWMC/helm-d', 'git'],
    ['https://github.com/ADWMC/helm-d/releases/tag/v0.7.1', 'git'],
    ['https://example.com/x.tgz', 'tarball'],
  ]) {
    const inspection = await invoke('inspect', spec, { registry: f.registry }, new AbortController().signal);
    assert.equal(inspection.status, 'accepted', `${spec}: ${JSON.stringify(inspection)}`);
    assert.equal(inspection.kind, kind, spec);
    assert.equal(inspection.bundle, null, spec);
  }
  assert.equal(fetches, 0, 'inspect must not fetch');

  // Install the fixture package through the backend operation directly
  // (with its own registry fetch), so the package is an updatable
  // registry bundle in the profile.
  const manifest = { name, version: '1.0.0', type: 'module',
    exports: { '.': './index.mjs', './package.json': './package.json' }, dsh: { bundle: { patch: 'cordis.patch.yml' } } };
  const bytes = gzipSync(Buffer.concat([
    tarFile('package.json', JSON.stringify(manifest)),
    tarFile('index.mjs', 'export default {};'),
    tarFile('cordis.patch.yml', '[]\n'),
    Buffer.alloc(1024),
  ]));
  const packument = { name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0':
    { ...manifest, dist: { tarball: 'https://registry.ohos-fixture.test/tar/1.0.0',
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` } } } };
  const registryFetch = async url => {
    const parsed = new URL(url);
    if (parsed.pathname === '/tar/1.0.0') return new Response(bytes);
    if (decodeURIComponent(parsed.pathname) === '/' + name) return new Response(JSON.stringify(packument));
    return new Response('', { status: 404 });
  };
  const tx = beginTransaction(f.dir);
  const installed = await runProfileOperation({ dir: f.dir }, ['add', name + '@1.0.0'],
    { fetchImpl: registryFetch, hostPackages: new Map(), outputBytes: 8192, lookupTimeoutMs: 5000 });
  assert.equal(installed.exitCode, 0, installed.output);
  tx.finish(true);
  assert.equal(JSON.parse(await readFile(join(f.dir, 'package.json'), 'utf8')).dependencies[name], '1.0.0');

  fetches = 0;
  const listing = await invoke('listVersions', name, {}, new AbortController().signal);
  assert.equal(listing.status, 'refused', JSON.stringify(listing));
  assert.match(listing.reason, /OHOS_PLUGIN_INSTALL_UNAVAILABLE/);
  assert.deepEqual(listing.attempts, []);
  assert.equal(fetches, 0, 'listVersions must not fetch');
  assert(manager);
});
