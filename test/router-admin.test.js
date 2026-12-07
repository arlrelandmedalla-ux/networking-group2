const assert = require('node:assert/strict');
const test = require('node:test');
const { openRouterAdminWindow } = require('../public/router-admin');

test('focuses the collector-managed router window', async () => {
  const calls = [];
  const didOpen = await openRouterAdminWindow('192.168.2.1', 'http://192.168.2.100:3180', async (...args) => {
    calls.push(args);
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true })
    };
  });

  assert.equal(didOpen, true);
  assert.deepEqual(calls, [[
    'http://192.168.2.100:3180/open-admin',
    {
      method: 'POST',
      cache: 'no-store',
      credentials: 'omit'
    }
  ]]);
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
