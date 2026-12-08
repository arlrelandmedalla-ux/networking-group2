const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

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

test('HTTP API persists SQLite data and admin session across server restarts', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-area-tracker-'));
  const databasePath = path.join(directory, 'tracker.db');
  const port = await availablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const sessionSecret = 'test-session-secret-with-sufficient-length';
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
        SESSION_SECRET: sessionSecret,
        NODE_ENV: 'production',
        TRUST_PROXY: '1'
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
    const headers = { 'X-Forwarded-Proto': 'https' };
    if (options.body) headers['Content-Type'] = 'application/json';
    if (options.cookie) headers.Cookie = options.cookie;
    if (options.ip) headers['X-Forwarded-For'] = options.ip;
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

  const scannerScript = await fetch(`${baseUrl}/vendor/html5-qrcode.min.js`);
  assert.equal(scannerScript.status, 200);
  assert.match(scannerScript.headers.get('content-type'), /javascript/);
  assert.ok((await scannerScript.text()).length > 10000);

  const routerAdminScript = await fetch(`${baseUrl}/router-admin.js`);
  assert.equal(routerAdminScript.status, 200);
  assert.match(routerAdminScript.headers.get('content-type'), /javascript/);

  const invalidAccess = await api('/api/access', {
    method: 'POST',
    body: { email: 'not-an-email' }
  });
  assert.equal(invalidAccess.response.status, 400);
  assert.equal(invalidAccess.data.error, 'Enter a valid email address.');

  const visitorClientId = 'c'.repeat(64);
  const visitorAccess = await api('/api/access', {
    method: 'POST',
    body: { email: 'visitor@example.com', clientId: visitorClientId },
    ip: '198.51.100.40'
  });
  assert.equal(visitorAccess.response.status, 200);
  assert.deepEqual(visitorAccess.data, { requiresPassword: false });

  const registration = await api('/api/register', {
    method: 'POST',
    body: { name: 'Test Visitor', email: 'visitor@example.com', clientId: visitorClientId },
    ip: '198.51.100.40'
  });
  assert.equal(registration.response.status, 201);
  assert.equal(registration.data.id, 1);
  assert.match(registration.data.qrImageData, /^data:image\/png;base64,/);

  const sameDayAccess = await api('/api/access', {
    method: 'POST',
    body: { email: 'visitor@example.com', clientId: visitorClientId }
  });
  assert.equal(sameDayAccess.data.registration.id, registration.data.id);
  assert.equal(sameDayAccess.data.registration.token, registration.data.token);

  const duplicateVisitorAccess = await api('/api/access', {
    method: 'POST',
    body: { email: 'visitor@example.com', clientId: 'd'.repeat(64) }
  });
  assert.equal(duplicateVisitorAccess.response.status, 409);
  assert.equal(duplicateVisitorAccess.data.code, 'VISITOR_SESSION_ACTIVE');

  const unconfiguredRouterHeartbeat = await api('/api/visitor/heartbeat', {
    method: 'POST',
    body: { token: registration.data.token, clientId: visitorClientId },
    ip: '198.51.100.40'
  });
  assert.equal(unconfiguredRouterHeartbeat.data.area, 'Unmapped');

  const login = await api('/api/admin/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'test-password' }
  });
  assert.equal(login.response.status, 200);
  const setCookies = login.response.headers.getSetCookie();
  assert.ok(setCookies.some((value) => value.toLowerCase().includes('secure')));
  const cookie = setCookies.map((value) => value.split(';', 1)[0]).join('; ');

  const router = await api('/api/admin/routers', {
    method: 'POST',
    cookie,
    body: { ipAddress: '192.168.1.25', areaName: 'Library' }
  });
  assert.equal(router.response.status, 201);

  const heartbeat = await api('/api/visitor/heartbeat', {
    method: 'POST',
    body: { token: registration.data.token, clientId: visitorClientId },
    ip: '192.168.1.25'
  });
  assert.equal(heartbeat.data.area, 'Library');

  const timeIn = await api('/api/admin/scan', {
    method: 'POST',
    cookie,
    body: { token: registration.data.token }
  });
  assert.equal(timeIn.data.action, 'time_in');
  const timeOut = await api('/api/admin/scan', {
    method: 'POST',
    cookie,
    body: { token: registration.data.token }
  });
  assert.equal(timeOut.data.action, 'time_out');

  const secondTimeIn = await api('/api/admin/scan', {
    method: 'POST',
    cookie,
    body: { token: registration.data.token }
  });
  assert.equal(secondTimeIn.data.action, 'time_in');
  const secondTimeOut = await api('/api/admin/scan', {
    method: 'POST',
    cookie,
    body: { token: registration.data.token }
  });
  assert.equal(secondTimeOut.data.action, 'time_out');

  await stopServer(child);
  startServer();
  await waitForServer();

  const session = await api('/api/admin/me', { cookie });
  assert.equal(session.data.authenticated, true);
  const records = await api('/api/admin/records?date=all', { cookie });
  assert.equal(records.data.length, 2);
  assert.ok(records.data.every((record) => record.name === 'Test Visitor' && record.id === registration.data.id));
  assert.equal(new Set(records.data.map((record) => record.visitId)).size, 2);
  const deletedVisit = await api(`/api/admin/records/${records.data[0].visitId}`, {
    method: 'DELETE',
    cookie
  });
  assert.equal(deletedVisit.response.status, 204);
  assert.equal((await api('/api/admin/records?date=all', { cookie })).data.length, 1);

  const logout = await api('/api/admin/logout', { method: 'POST', cookie });
  assert.equal(logout.data.ok, true);
  const signedOut = await api('/api/admin/me', { cookie: '' });
  assert.equal(signedOut.data.authenticated, false);
});
