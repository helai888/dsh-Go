import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { fixture, name, hash } from './plugin-package-harness.mjs';
const dispatcherModule = process.env.DSH_PLUGIN_DISPATCHER_MODULE
  ? pathToFileURL(resolve(process.env.DSH_PLUGIN_DISPATCHER_MODULE))
  : new URL('../../ohos/net/dispatcher.mjs', import.meta.url);
const { createHttpDispatcher } = await import(dispatcherModule);
const primary = 'https://registry.ohos-fixture.test', fallback = 'https://fallback.ohos-fixture.test';
// Inspection is a local verdict on this host: even with a primary registry
// that hangs, disconnects or answers garbage — and a fallback configured —
// inspect() must answer from the spec alone and touch no network. Registry
// resolution (with its fallback classification) happens only inside the
// install/update operations the user explicitly starts.
for (const mode of ['disconnect', 'body-timeout', 'cancel', 'invalid-json']) {
  test(`actual manager registry ${mode} stays local during inspection`, { timeout: 15000 }, async t => {
    const dispatcher = createHttpDispatcher({ proxyEnv: {}, bodyTimeout: 80, headersTimeout: 1000 });
    t.after(() => dispatcher.destroy());
    const requestedUrls = [];
    const f = await fixture(t, {}, { network: {
      fallbackRegistries: [fallback],
      onRequest(req, res) {
        res.writeHead(500).end();
        return true;
      },
      createFetch(localOrigin) {
        return (input, init) => {
          const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
          assert([primary, fallback].includes(url.origin)); assert.equal(url.protocol, 'https:');
          requestedUrls.push(url.href);
          return fetch(localOrigin + (url.origin === primary ? '/primary' : '/fallback') + url.pathname, { ...init, dispatcher });
        };
      },
    } });
    f.facts.transport = 'real global fetch with explicit OH createHttpDispatcher; fixed HTTPS fixture URLs mapped to own loopback HTTP transport';
    f.facts.registrySha256 = hash(await readFile(new URL('./registry.mjs', pathToFileURL(resolve(process.env.DSH_PLUGIN_BACKEND_MODULE)))));
    const before = await f.snapshot(true);
    const result = await f.invoke('inspect', name + '@1.0.0', { registry: primary }, new AbortController().signal);
    f.facts.requestedHttpsUrls = requestedUrls;
    assert.equal(result.status, 'accepted', JSON.stringify(result));
    assert.equal(result.kind, 'registry');
    assert.equal(result.bundle, null);
    assert.equal(result.registry, primary + '/');
    assert.equal(result.name, name);
    assert.equal(result.version, '1.0.0');
    assert.deepEqual(requestedUrls, [], 'inspection must not contact any registry');
    assert.deepEqual(f.facts.requests, []);
    assert.deepEqual(await f.snapshot(true), before, 'inspection changes no profile file');
  });
}
