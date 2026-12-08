const assert = require('node:assert/strict');
const test = require('node:test');
const { openRouterAdminWindow } = require('../public/router-admin');

test('focuses the collector-managed router window', async () => {
  const calls = [];
  const didOpen = await openRouterAdminWindow('192.168.2.1', 'http://192.168.2.100:3180', async (...args) => {
    calls.push(args);
    return {
      ok: true,
      status: 202,
      json: async () => ({ ok: true, opening: true })
    };
  });

  assert.equal(didOpen, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'http://127.0.0.1:3180/open-admin?routerIp=192.168.2.1');
  assert.deepEqual({
    method: calls[0][1].method,
    cache: calls[0][1].cache,
    credentials: calls[0][1].credentials
  }, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'omit'
  });
  assert.ok(calls[0][1].signal instanceof AbortSignal);
});

test('reports when the collector cannot open its router window', async () => {
  await assert.rejects(
    openRouterAdminWindow('192.168.3.1', 'http://192.168.3.100:3180', async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'Router window is not ready.' })
    })),
    /Router window is not ready/
  );
});

test('reports when no collector pairing endpoint is available', async () => {
  await assert.rejects(
    openRouterAdminWindow('192.168.3.1', null),
    /collector has no local connection/
  );
});

test('reports when the collector does not respond promptly', async () => {
  await assert.rejects(
    openRouterAdminWindow(
      '192.168.3.1',
      'http://192.168.3.100:3180',
      (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
      1
    ),
    /Timed out waiting for the router collector/
  );
});
