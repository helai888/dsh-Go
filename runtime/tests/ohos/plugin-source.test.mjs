import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArchiveSpec, parseGitSpec, resolveArchiveSource, resolveGitSource } from '../../ohos/plugins/source.mjs';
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

test('backend accepts registry, archive and GitHub git specs, refuses the rest', () => {
  const backend = createPluginBackend({ fetchImpl: async () => { throw new Error('no network'); } });
  for (const ok of ['lodash', '@adwmc/helm-d@0.7.1', 'https://example.com/x.tgz',
    'https://github.com/ADWMC/helm-d', 'https://github.com/ADWMC/helm-d/releases/tag/v0.7.1',
    'git+https://github.com/ADWMC/helm-d.git#009a159b2dd6feb8e1e8cdbd36d82d55adb6a56f'])
    assert.equal(backend.accepts(ok), true, ok);
  for (const bad of ['github:ADWMC/helm-d', '/tmp/x.tgz',
    'https://github.com/ADWMC/helm-d/issues', 'http://example.com/x.tgz',
    'git+ssh://git@github.com/ADWMC/helm-d.git', 'git+https://gitlab.com/ADWMC/helm-d.git',
    'git://github.com/ADWMC/helm-d.git', 'https://user:pw@github.com/ADWMC/helm-d.git'])
    assert.equal(backend.accepts(bad), false, bad);
});

test('git spec parsing keeps the ref and strips the .git suffix', () => {
  assert.deepEqual(parseGitSpec('git+https://github.com/kingcharleslzy-ai/DSH-Spicy.git#009a159b2dd6feb8e1e8cdbd36d82d55adb6a56f'),
    { type: 'git', owner: 'kingcharleslzy-ai', repo: 'DSH-Spicy', ref: '009a159b2dd6feb8e1e8cdbd36d82d55adb6a56f' });
  assert.deepEqual(parseGitSpec('git+https://github.com/ADWMC/helm-d#v0.7.1'),
    { type: 'git', owner: 'ADWMC', repo: 'helm-d', ref: 'v0.7.1' });
  assert.deepEqual(parseGitSpec('git+https://github.com/ADWMC/helm-d.git'),
    { type: 'git', owner: 'ADWMC', repo: 'helm-d' });
  for (const bad of ['git+https://github.com/ADWMC', 'git+https://github.com/ADWMC/helm-d/tree/main',
    'git+https://github.com/ADWMC/helm-d#', 'helm-d', ''])
    assert.throws(() => parseGitSpec(bad), error => error.code === 'ERR_OHOS_PLUGIN_PACKAGE', `should refuse: ${bad}`);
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

const spicySha = '009a159b2dd6feb8e1e8cdbd36d82d55adb6a56f';

/** A stub GitHub API for a DSH-Spicy-shaped repository. */
function githubStub({ releaseAssets, tagObjectType = 'tag' } = {}) {
  const manifest = { name: 'dsh-qwen-studio', version: '3.1.3' };
  return async url => {
    if (url.endsWith('/git/matching-refs/tags?per_page=100')) return new Response(JSON.stringify([
      { ref: 'refs/tags/v3.1.2', object: { sha: 'a'.repeat(40), type: 'commit' } },
      { ref: 'refs/tags/v3.1.3', object: { sha: 'b'.repeat(40), type: tagObjectType } }]));
    if (url.endsWith(`/git/tags/${'b'.repeat(40)}`))
      return new Response(JSON.stringify({ object: { sha: spicySha, type: 'commit' } }));
    if (url.endsWith('/releases/tags/v3.1.3')) return new Response(JSON.stringify(
      { tag_name: 'v3.1.3', assets: (releaseAssets ?? ['dsh-qwen-studio.tgz', 'dsh-qwen-studio-3.1.3.tgz'])
        .map(name => ({ name, browser_download_url: `https://github.com/kingcharleslzy-ai/DSH-Spicy/releases/download/v3.1.3/${name}` })) }));
    if (url.includes('/contents/package.json')) return new Response(JSON.stringify(
      { content: Buffer.from(JSON.stringify(manifest)).toString('base64') }));
    return new Response('', { status: 404 });
  };
}

test('git resolution matches a pinned commit to its release and prefers the name-version asset', async () => {
  const resolved = await resolveGitSource(
    { type: 'git', owner: 'kingcharleslzy-ai', repo: 'DSH-Spicy', ref: spicySha },
    { fetchImpl: githubStub() });
  assert.deepEqual(resolved, { url: 'https://github.com/kingcharleslzy-ai/DSH-Spicy/releases/download/v3.1.3/dsh-qwen-studio-3.1.3.tgz', via: 'release' });
  const directTag = await resolveGitSource(
    { type: 'git', owner: 'kingcharleslzy-ai', repo: 'DSH-Spicy', ref: 'v3.1.3' },
    { fetchImpl: githubStub({ tagObjectType: 'commit' }) });
  assert.equal(directTag.via, 'release');
});

test('git resolution falls back to the codeload source archive when no release matches', async () => {
  const resolved = await resolveGitSource(
    { type: 'git', owner: 'kingcharleslzy-ai', repo: 'DSH-Spicy', ref: 'c'.repeat(40) },
    { fetchImpl: githubStub() });
  assert.deepEqual(resolved, { url: `https://codeload.github.com/kingcharleslzy-ai/DSH-Spicy/tar.gz/${'c'.repeat(40)}`, via: 'codeload', ref: 'c'.repeat(40) });
  await assert.rejects(() => resolveGitSource(
    { type: 'git', owner: 'kingcharleslzy-ai', repo: 'DSH-Spicy', ref: spicySha },
    { fetchImpl: githubStub({ releaseAssets: [] }) }), /no installable \.tgz asset/);
});
