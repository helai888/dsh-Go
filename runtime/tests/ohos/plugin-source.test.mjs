import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArchiveSpec, resolveArchiveSource } from '../../ohos/plugins/source.mjs';
import { createPluginBackend } from '../../ohos/plugins/backend.mjs';

test('archive spec parsing accepts tarball URLs and GitHub links only', () => {
  assert.deepEqual(parseArchiveSpec('https://example.com/x/y.tgz'),
    { type: 'archive', url: 'https://example.com/x/y.tgz' });
  assert.deepEqual(parseArchiveSpec('https://example.com/x/y.tar.gz'),
    { type: 'archive', url: 'https://example.com/x/y.tar.gz' });
  assert.deepEqual(parseArchiveSpec('https://github.com/ADWMC/helm-d/releases/download/v0.7.1/helm-d.tgz'),
    { type: 'archive', url: 'https://github.com/ADWMC/helm-d/releases/download/v0.7.1/helm-d.tgz' });
  assert.deepEqual(parseArchiveSpec('https://github.com/ADWMC/helm-d'),
    { type: 'github', owner: 'ADWMC', repo: 'helm-d' });
  assert.deepEqual(parseArchiveSpec('https://github.com/ADWMC/helm-d.git/'),
    { type: 'github', owner: 'ADWMC', repo: 'helm-d' });
  assert.deepEqual(parseArchiveSpec('https://github.com/ADWMC/helm-d/releases/tag/v0.7.1'),
    { type: 'github', owner: 'ADWMC', repo: 'helm-d', tag: 'v0.7.1' });
  for (const bad of ['http://example.com/x.tgz', 'https://user:pw@example.com/x.tgz',
    'https://example.com/x.tgz?dl=1', 'https://example.com/x.tgz#frag',
    'git+https://github.com/ADWMC/helm-d', 'github:ADWMC/helm-d', '/tmp/x.tgz', 'file:///tmp/x.tgz',
    'https://gitlab.com/a/b', 'https://github.com/ADWMC/helm-d/issues', 'https://github.com/ADWMC',
    'helm-d', '']) {
    assert.throws(() => parseArchiveSpec(bad),
      error => error.code === 'ERR_OHOS_PLUGIN_PACKAGE', `should refuse: ${bad}`);
  }
});

test('backend accepts registry and archive specs, refuses the rest', () => {
  const backend = createPluginBackend({ fetchImpl: async () => { throw new Error('no network'); } });
  for (const ok of ['lodash', '@adwmc/helm-d@0.7.1', 'https://example.com/x.tgz',
    'https://github.com/ADWMC/helm-d', 'https://github.com/ADWMC/helm-d/releases/tag/v0.7.1'])
    assert.equal(backend.accepts(ok), true, ok);
  for (const bad of ['git+https://github.com/ADWMC/helm-d', 'github:ADWMC/helm-d', '/tmp/x.tgz',
    'https://github.com/ADWMC/helm-d/issues', 'http://example.com/x.tgz'])
    assert.equal(backend.accepts(bad), false, bad);
});

const releaseWith = assets => ({ assets: assets.map(name => ({ name,
  browser_download_url: `https://github.com/o/r/releases/download/v1/${name}` })) });

test('GitHub resolution prefers the repository-named asset, then a single asset', async () => {
  let asked;
  const fetchImpl = async url => { asked = url; return new Response(JSON.stringify(
    releaseWith(['adwmc-helm-d-0.7.1.tgz', 'helm-d.tgz', 'helmd.tgz', 'notes.txt']))); };
  const byTag = await resolveArchiveSource(
    { type: 'github', owner: 'ADWMC', repo: 'helm-d', tag: 'v0.7.1' }, { fetchImpl });
  assert.equal(asked, 'https://api.github.com/repos/ADWMC/helm-d/releases/tags/v0.7.1');
  assert.equal(byTag.url, 'https://github.com/o/r/releases/download/v1/helm-d.tgz');
  const latest = await resolveArchiveSource({ type: 'github', owner: 'o', repo: 'r' },
    { fetchImpl: async () => new Response(JSON.stringify(releaseWith(['only.tgz']))) });
  assert.equal(latest.url, 'https://github.com/o/r/releases/download/v1/only.tgz');
  const direct = await resolveArchiveSource({ type: 'archive', url: 'https://example.com/a.tgz' },
    { fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.equal(direct.url, 'https://example.com/a.tgz');
});

test('GitHub resolution refuses ambiguous, empty and missing releases', async () => {
  await assert.rejects(() => resolveArchiveSource({ type: 'github', owner: 'o', repo: 'r' },
    { fetchImpl: async () => new Response(JSON.stringify(releaseWith(['a.tgz', 'b.tgz']))) }),
    /multiple \.tgz assets/);
  await assert.rejects(() => resolveArchiveSource({ type: 'github', owner: 'o', repo: 'r' },
    { fetchImpl: async () => new Response(JSON.stringify(releaseWith(['notes.txt']))) }),
    /no installable \.tgz asset/);
  await assert.rejects(() => resolveArchiveSource({ type: 'github', owner: 'o', repo: 'r' },
    { fetchImpl: async () => new Response('', { status: 404 }) }), /not found/);
});
