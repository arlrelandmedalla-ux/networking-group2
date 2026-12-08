const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createAdminOpenServer,
  createPairingServer,
  findInterfaceForRouter,
  normalizeRemoteIpv4
} = require('../scripts/router-pairing');

test('pairing server links only the device matching the request IP', async (t) => {
  const token = 'a'.repeat(32);
  const deviceId = 'b'.repeat(64);
  const paired = [];
  const server = createPairingServer({
    routerIp: '192.168.2.1',
    areaName: 'Area 1',
    getSnapshot: () => ({
      observedAt: Date.now(),
      devices: [{ deviceId, ipAddress: '127.0.0.1' }]
    }),
    pairDevice: async (request) => paired.push(request)
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/pair?token=${token}`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Phone paired/);
  assert.deepEqual(paired, [{ token, routerIp: '192.168.2.1', deviceId }]);
});

test('pairing server exposes current-area detection only to the visitor site', async (t) => {
  const allowedOrigin = 'https://tracker.example';
  let snapshot = { observedAt: Date.now(), devices: [] };
  const paired = [];
  const server = createPairingServer({
    routerIp: '192.168.2.1',
    areaName: 'Area 1',
    allowedOrigin,
    getSnapshot: () => snapshot,
    pairDevice: async (request) => paired.push(request)
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const statusUrl = `http://127.0.0.1:${server.address().port}/status`;
  const preflight = await fetch(statusUrl, {
    method: 'OPTIONS',
    headers: {
      Origin: allowedOrigin,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), allowedOrigin);
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

  const waiting = await fetch(statusUrl, { headers: { Origin: allowedOrigin } });
  assert.equal(waiting.status, 200);
  assert.deepEqual(await waiting.json(), {
    areaName: 'Area 1',
    snapshotFresh: true,
    deviceDetected: false,
    deviceId: null
  });

  snapshot = {
    observedAt: Date.now(),
    devices: [{ deviceId: 'b'.repeat(64), ipAddress: '127.0.0.1' }]
  };
  const status = await fetch(statusUrl, { headers: { Origin: allowedOrigin } });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), {
    areaName: 'Area 1',
    snapshotFresh: true,
    deviceDetected: true,
    deviceId: 'b'.repeat(64)
  });

  const token = 'a'.repeat(32);
  const pairUrl = `${statusUrl.replace('/status', '/pair')}?token=${token}`;
  const pairPreflight = await fetch(pairUrl, {
    method: 'OPTIONS',
    headers: {
      Origin: allowedOrigin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(pairPreflight.status, 204);
  assert.match(pairPreflight.headers.get('access-control-allow-methods'), /POST/);

  const pairResponse = await fetch(pairUrl, {
    method: 'POST',
    headers: { Origin: allowedOrigin }
  });
  assert.equal(pairResponse.status, 200);
  assert.deepEqual(await pairResponse.json(), {
    ok: true,
    areaName: 'Area 1',
    deviceId: 'b'.repeat(64)
  });
  assert.deepEqual(paired, [{
    token,
    routerIp: '192.168.2.1',
    deviceId: 'b'.repeat(64)
  }]);

  const unauthorized = await fetch(statusUrl, { headers: { Origin: 'https://other.example' } });
  assert.equal(unauthorized.status, 403);
});

test('router admin request responds before Chrome startup finishes and logs a launch error', async (t) => {
  const allowedOrigin = 'https://tracker.example';
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => { console.error = originalConsoleError; });

  let rejectOpening;
  let openedRouterIp;
  const server = createAdminOpenServer({
    allowedOrigin,
    openRouterAdmin: (routerIp) => {
      openedRouterIp = routerIp;
      return new Promise((_resolve, reject) => {
        rejectOpening = reject;
      });
    }
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const openAdminUrl = `http://127.0.0.1:${server.address().port}/open-admin?routerIp=192.168.3.1`;
  const preflight = await fetch(openAdminUrl, {
    method: 'OPTIONS',
    headers: {
      Origin: allowedOrigin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), allowedOrigin);
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

  let responseReturned = false;
  let launchFinished = false;
  const request = fetch(openAdminUrl, {
    method: 'POST',
    headers: { Origin: allowedOrigin }
  }).then((response) => {
    responseReturned = true;
    return response;
  });
  let timer;
  await Promise.race([
    request,
    new Promise((resolve) => { timer = setTimeout(resolve, 500); })
  ]);
  clearTimeout(timer);
  const respondedBeforeLaunch = responseReturned && !launchFinished;
  launchFinished = true;
  rejectOpening(new Error('Chrome launch failed.'));
  const response = await request;

  assert.equal(openedRouterIp, '192.168.3.1');
  assert.equal(respondedBeforeLaunch, true);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true, opening: true });
  await new Promise(setImmediate);
  assert.match(errors.join(' '), /Chrome launch failed/);
});

test('local admin-open server rejects malformed router IPs and untrusted origins', async (t) => {
  const server = createAdminOpenServer({
    allowedOrigin: 'https://tracker.example',
    openRouterAdmin: () => assert.fail('invalid requests must not open a router')
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}/open-admin`;
  const invalidIp = await fetch(`${baseUrl}?routerIp=not-an-ip`, {
    method: 'POST',
    headers: { Origin: 'https://tracker.example' }
  });
  assert.equal(invalidIp.status, 400);

  const untrustedOrigin = await fetch(`${baseUrl}?routerIp=192.168.3.1`, {
    method: 'POST',
    headers: { Origin: 'https://attacker.example' }
  });
  assert.equal(untrustedOrigin.status, 403);
});

test('pairing server rejects stale snapshots', async (t) => {
  const server = createPairingServer({
    routerIp: '192.168.2.1',
    areaName: 'Area 1',
    getSnapshot: () => ({
      observedAt: Date.now() - 61000,
      devices: [{ deviceId: 'b'.repeat(64), ipAddress: '127.0.0.1' }]
    }),
    pairDevice: async () => assert.fail('stale snapshot must not pair')
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const token = 'a'.repeat(32);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/pair?token=${token}`);
  assert.equal(response.status, 503);
});

test('pairing server rejects an IP that is not in the router snapshot', async (t) => {
  const server = createPairingServer({
    routerIp: '192.168.2.1',
    areaName: 'Area 1',
    getSnapshot: () => ({
      observedAt: Date.now(),
      devices: [{ deviceId: 'b'.repeat(64), ipAddress: '127.0.0.2' }]
    }),
    pairDevice: async () => assert.fail('unmatched client must not pair')
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/pair?token=${'a'.repeat(32)}`);
  assert.equal(response.status, 409);
  assert.match(await response.text(), /Pair button will appear automatically after a fresh scan/);
});

test('router interface selection matches IPv4 network masks', () => {
  const interfaces = {
    loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    wifi: [{ address: '192.168.2.100', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    ethernet: [{ address: '192.168.3.100', netmask: '255.255.255.0', family: 4, internal: false }]
  };

  assert.deepEqual(findInterfaceForRouter('192.168.3.1', interfaces), {
    name: 'ethernet',
    address: '192.168.3.100'
  });
  assert.equal(findInterfaceForRouter('192.168.4.1', interfaces), null);
  assert.equal(normalizeRemoteIpv4('::ffff:192.168.3.42'), '192.168.3.42');
});
