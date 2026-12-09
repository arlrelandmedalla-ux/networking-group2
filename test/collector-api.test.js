const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function stopServer(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

test('authenticated router snapshots update a visitor area without visitor heartbeats', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-area-collector-'));
  const databasePath = path.join(directory, 'tracker.db');
  const port = await availablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const collectorSecret = 'collector-test-secret-that-is-at-least-thirty-two-bytes';
  let child;

  function startServer() {
    child = spawn(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      stdio: 'ignore',
      env: {
        ...process.env,
        VERCEL: '',
        PORT: String(port),
        SQLITE_DATABASE_PATH: databasePath,
        ADMIN_EMAIL: 'admin@example.com',
        ADMIN_PASSWORD: 'test-password',
        SESSION_SECRET: 'test-session-secret-with-sufficient-length',
        ROUTER_COLLECTOR_SECRET: collectorSecret,
        NODE_ENV: 'test',
        TRUST_PROXY: ''
      }
    });
  }

  async function waitForServer() {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Server exited with code ${child.exitCode}.`);
      try {
        await fetch(`${baseUrl}/api/admin/me`);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error('Server did not start in time.');
  }

  async function api(endpoint, options = {}) {
    const headers = {};
    if (options.body) headers['Content-Type'] = 'application/json';
    if (options.cookie) headers.Cookie = options.cookie;
    if (options.secret) headers.Authorization = `Bearer ${options.secret}`;
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const text = await response.text();
    return { response, data: text ? JSON.parse(text) : null };
  }

  t.after(async () => {
    await stopServer(child);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  startServer();
  await waitForServer();

  const unauthorized = await api('/api/collector/config');
  assert.equal(unauthorized.response.status, 401);
  const unauthorizedRefresh = await api('/api/admin/collector/refresh', {
    method: 'POST',
    body: { routerIp: '192.168.2.1' }
  });
  assert.equal(unauthorizedRefresh.response.status, 401);
  const login = await api('/api/admin/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'test-password' }
  });
  const cookie = login.response.headers.getSetCookie().map((value) => value.split(';', 1)[0]).join('; ');
  assert.equal(login.response.status, 200);

  const router = await api('/api/admin/routers', {
    method: 'POST',
    cookie,
    body: { ipAddress: '192.168.2.1', areaName: 'Area 1' }
  });
  assert.equal(router.response.status, 201);

  const unauthenticatedPairingUpdate = await api('/api/collector/pairing-urls', {
    method: 'POST',
    body: { routers: [{ routerIp: '192.168.2.1', pairingUrl: 'http://192.168.2.100:3180' }] }
  });
  assert.equal(unauthenticatedPairingUpdate.response.status, 401);
  const invalidPairingUrl = await api('/api/collector/pairing-urls', {
    method: 'POST',
    secret: collectorSecret,
    body: { routers: [{ routerIp: '192.168.2.1', pairingUrl: 'http://example.com:3180' }] }
  });
  assert.equal(invalidPairingUrl.response.status, 400);

  const clientId = 'c'.repeat(64);
  const otherClientId = 'd'.repeat(64);
  const visitorAccess = await api('/api/access', {
    method: 'POST',
    body: { email: 'visitor@example.com', clientId }
  });
  assert.equal(visitorAccess.response.status, 200);
  assert.deepEqual(visitorAccess.data, { requiresPassword: false });

  const registration = await api('/api/register', {
    method: 'POST',
    body: { name: 'Tracked Visitor', email: 'visitor@example.com', clientId }
  });
  const blockedVisitorAccess = await api('/api/access', {
    method: 'POST',
    body: { email: 'visitor@example.com', clientId: otherClientId }
  });
  assert.equal(blockedVisitorAccess.response.status, 409);
  assert.equal(blockedVisitorAccess.data.code, 'VISITOR_SESSION_ACTIVE');
  assert.match(blockedVisitorAccess.data.error, /Please try another account after midnight/);
  const blockedDuplicateRegistration = await api('/api/register', {
    method: 'POST',
    body: { name: 'Another Visitor', email: 'visitor@example.com', clientId: otherClientId }
  });
  assert.equal(blockedDuplicateRegistration.response.status, 409);
  assert.equal(blockedDuplicateRegistration.data.code, 'VISITOR_SESSION_ACTIVE');

  const pairingUpdate = await api('/api/collector/pairing-urls', {
    method: 'POST',
    secret: collectorSecret,
    body: { routers: [{ routerIp: '192.168.2.1', pairingUrl: 'http://192.168.2.100:3180' }] }
  });
  assert.equal(pairingUpdate.response.status, 200);
  const pairingLinks = await api('/api/visitor/pairing-links', {
    method: 'POST',
    body: { token: registration.data.token, clientId }
  });
  assert.equal(pairingLinks.response.status, 200);
  assert.deepEqual(pairingLinks.data.areas, ['Area 1']);
  assert.deepEqual(pairingLinks.data.pairedDeviceIds, []);
  assert.equal(pairingLinks.data.sessionClaimedToday, true);
  assert.deepEqual(pairingLinks.data.links, [{
    routerIp: '192.168.2.1',
    areaName: 'Area 1',
    pairingUrl: 'http://192.168.2.100:3180'
  }]);

  const scan = await api('/api/admin/scan', {
    method: 'POST',
    cookie,
    body: { token: registration.data.token }
  });
  assert.equal(scan.data.action, 'time_in');
  const awaitingDeviceLink = await api('/api/admin/active-users', { cookie });
  assert.equal(awaitingDeviceLink.data[0].currentArea, 'Waiting for phone pairing');
  assert.equal(awaitingDeviceLink.data[0].currentIp, null);

  const device = {
    deviceId: 'b'.repeat(64),
    deviceSuffix: '0002',
    deviceName: 'Test phone',
    ipAddress: '192.168.2.102',
    connectionType: 'Wireless'
  };
  const snapshot = await api('/api/collector/snapshot', {
    method: 'POST',
    secret: collectorSecret,
    body: { routerIp: '192.168.2.1', devices: [device] }
  });
  assert.equal(snapshot.response.status, 200);
  assert.equal(snapshot.data.areaName, 'Area 1');

  const pairing = await api('/api/visitor/pair', {
    method: 'POST',
    body: {
      token: registration.data.token,
      routerIp: '192.168.2.1',
      deviceId: device.deviceId,
      clientId
    }
  });
  assert.equal(pairing.response.status, 200);
  assert.equal(pairing.data.ok, true);
  assert.equal(pairing.data.areaName, 'Area 1');
  const pairedLinkState = await api('/api/visitor/pairing-links', {
    method: 'POST',
    body: { token: registration.data.token, clientId }
  });
  assert.deepEqual(pairedLinkState.data.pairedDeviceIds, [device.deviceId]);
  assert.equal(pairedLinkState.data.sessionClaimedToday, true);

  const heartbeat = await api('/api/visitor/heartbeat', {
    method: 'POST',
    body: { token: registration.data.token, clientId },
    ip: '203.0.113.8'
  });
  assert.equal(heartbeat.response.status, 200);
  const active = await api('/api/admin/active-users', { cookie });
  assert.equal(active.data[0].email, 'visitor@example.com');
  assert.equal(active.data[0].id, registration.data.id);
  assert.equal(active.data[0].currentArea, 'Area 1');
  assert.equal(active.data[0].currentIp, '192.168.2.102');

  const devices = await api('/api/admin/collector/devices', { cookie });
  assert.equal(devices.data.enabled, true);
  assert.equal(devices.data.collectorOnline, true);
  assert.ok(devices.data.lastCollectorSeenAt);
  assert.equal(devices.response.headers.get('cache-control'), 'no-store');
  assert.equal(devices.data.devices[0].deviceId, device.deviceId);

  const tracking = await api('/api/admin/tracking', { cookie });
  assert.equal(tracking.response.status, 200);
  assert.equal(tracking.response.headers.get('cache-control'), 'no-store');
  assert.equal(tracking.data.activeUsers[0].currentArea, 'Area 1');
  assert.equal(tracking.data.collector.devices[0].deviceId, device.deviceId);

  const secondRouter = await api('/api/admin/routers', {
    method: 'POST',
    cookie,
    body: { ipAddress: '192.168.3.1', areaName: 'Area 2' }
  });
  assert.equal(secondRouter.response.status, 201);
  const refreshRequest = await api('/api/admin/collector/refresh', {
    method: 'POST',
    cookie,
    body: { routerIp: '192.168.3.1' }
  });
  assert.equal(refreshRequest.response.status, 202);
  assert.equal(refreshRequest.data.ok, true);
  assert.match(refreshRequest.data.requestId, /^[0-9a-f-]{36}$/);
  const collectorConfig = await api('/api/collector/config', { secret: collectorSecret });
  assert.equal(collectorConfig.data.routers.find((router) => router.ipAddress === '192.168.3.1').refreshRequestId,
    refreshRequest.data.requestId);
  const invalidRefresh = await api('/api/admin/collector/refresh', {
    method: 'POST',
    cookie,
    body: { routerIp: '192.168.3.99' }
  });
  assert.equal(invalidRefresh.response.status, 400);
  const secondPairingUrl = await api('/api/collector/pairing-urls', {
    method: 'POST',
    secret: collectorSecret,
    body: {
      routers: [
        { routerIp: '192.168.2.1', pairingUrl: 'http://192.168.2.100:3180' },
        { routerIp: '192.168.3.1', pairingUrl: 'http://192.168.3.100:3180' }
      ]
    }
  });
  assert.equal(secondPairingUrl.response.status, 200);
  const secondPairingLinks = await api('/api/visitor/pairing-links', {
    method: 'POST',
    body: { token: registration.data.token, clientId }
  });
  assert.equal(secondPairingLinks.data.links.length, 2);
  assert.deepEqual(secondPairingLinks.data.areas, ['Area 1', 'Area 2']);
  assert.deepEqual(secondPairingLinks.data.pairedDeviceIds, [device.deviceId]);
  const unscannedTracking = await api('/api/admin/tracking', { cookie });
  assert.equal(unscannedTracking.data.collector.routerSnapshotsFresh, false);
  assert.equal(unscannedTracking.data.activeUsers[0].currentArea, 'Area 1');

  const movedDeviceSnapshot = await api('/api/collector/snapshot', {
    method: 'POST',
    secret: collectorSecret,
    body: {
      routerIp: '192.168.3.1',
      devices: [{ ...device, ipAddress: '192.168.3.101' }]
    }
  });
  assert.equal(movedDeviceSnapshot.response.status, 200);
  const movedAutomatically = await api('/api/admin/active-users', { cookie });
  assert.equal(movedAutomatically.data[0].id, registration.data.id);
  assert.equal(movedAutomatically.data[0].currentArea, 'Area 2');
  assert.equal(movedAutomatically.data[0].currentIp, '192.168.3.101');
  const movedTracking = await api('/api/admin/tracking', { cookie });
  assert.equal(movedTracking.data.activeUsers[0].currentArea, 'Area 2');
  assert.equal(movedTracking.data.activeUsers[0].currentIp, '192.168.3.101');
  const movedDevice = movedTracking.data.collector.devices.find((entry) => (
    entry.deviceId === device.deviceId && entry.ipAddress === '192.168.3.101'
  ));
  assert.equal(movedDevice.areaName, movedTracking.data.activeUsers[0].currentArea);

  const secondDevice = {
    deviceId: 'c'.repeat(64),
    deviceSuffix: '0003',
    deviceName: 'Test phone on Area 2',
    ipAddress: '192.168.3.102',
    connectionType: 'Wireless'
  };
  const secondSnapshot = await api('/api/collector/snapshot', {
    method: 'POST',
    secret: collectorSecret,
    body: { routerIp: '192.168.3.1', devices: [secondDevice] }
  });
  assert.equal(secondSnapshot.response.status, 200);
  const secondPairing = await api('/api/visitor/pair', {
    method: 'POST',
    body: {
      token: registration.data.token,
      routerIp: '192.168.3.1',
      deviceId: secondDevice.deviceId,
      clientId
    }
  });
  assert.equal(secondPairing.response.status, 200);
  const bothDevicesPaired = await api('/api/visitor/pairing-links', {
    method: 'POST',
    body: { token: registration.data.token, clientId }
  });
  assert.deepEqual(bothDevicesPaired.data.pairedDeviceIds.sort(), [device.deviceId, secondDevice.deviceId].sort());

  const otherClientLinks = await api('/api/visitor/pairing-links', {
    method: 'POST',
    body: { token: registration.data.token, clientId: otherClientId }
  });
  assert.equal(otherClientLinks.response.status, 409);
  assert.equal(otherClientLinks.data.code, 'VISITOR_SESSION_ACTIVE');
  const blockedHeartbeat = await api('/api/visitor/heartbeat', {
    method: 'POST',
    body: { token: registration.data.token, clientId: otherClientId }
  });
  assert.equal(blockedHeartbeat.response.status, 409);
  assert.equal(blockedHeartbeat.data.code, 'VISITOR_SESSION_ACTIVE');

  const blockedPairing = await api('/api/visitor/pair', {
    method: 'POST',
    body: {
      token: registration.data.token,
      routerIp: '192.168.3.1',
      deviceId: secondDevice.deviceId,
      clientId: otherClientId,
      transferSession: true
    }
  });
  assert.equal(blockedPairing.response.status, 409);
  assert.equal(blockedPairing.data.code, 'VISITOR_SESSION_ACTIVE');
  const stillActiveLinks = await api('/api/visitor/pairing-links', {
    method: 'POST',
    body: { token: registration.data.token, clientId }
  });
  assert.equal(stillActiveLinks.response.status, 200);
  assert.equal(stillActiveLinks.data.sessionClaimedToday, true);
  assert.deepEqual(stillActiveLinks.data.pairedDeviceIds.sort(), [device.deviceId, secondDevice.deviceId].sort());
  const activeClientHeartbeat = await api('/api/visitor/heartbeat', {
    method: 'POST',
    body: { token: registration.data.token, clientId }
  });
  assert.equal(activeClientHeartbeat.response.status, 200);

  const moved = await api('/api/admin/active-users', { cookie });
  assert.equal(moved.data[0].currentArea, 'Area 2');
  assert.equal(moved.data[0].currentIp, '192.168.3.102');

  for (const routerIp of ['192.168.2.1', '192.168.3.1']) {
    const disconnectedSnapshot = await api('/api/collector/snapshot', {
      method: 'POST',
      secret: collectorSecret,
      body: { routerIp, devices: [] }
    });
    assert.equal(disconnectedSnapshot.response.status, 200);
  }
  const disconnectedTracking = await api('/api/admin/tracking', { cookie });
  assert.equal(disconnectedTracking.data.collector.routerSnapshotsFresh, true);
  assert.equal(disconnectedTracking.data.activeUsers[0].currentArea, 'Disconnected');
  assert.equal(disconnectedTracking.data.activeUsers[0].currentIp, '192.168.3.102');

  const statusDatabase = new DatabaseSync(databasePath);
  statusDatabase.prepare("UPDATE routers SET pairing_updated_at = datetime('now', '-2 minutes')").run();
  statusDatabase.close();
  const offlineStatus = await api('/api/admin/collector/devices', { cookie });
  assert.equal(offlineStatus.data.collectorOnline, false);

  const invalidDevice = await api('/api/collector/snapshot', {
    method: 'POST',
    secret: collectorSecret,
    body: { routerIp: '192.168.2.1', devices: [{ ...device, deviceId: 'not-a-hash' }] }
  });
  assert.equal(invalidDevice.response.status, 400);
});
