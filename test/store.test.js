const assert = require('node:assert/strict');
const test = require('node:test');
const bcrypt = require('bcryptjs');
const { createSqliteStore, createStore, initializeSqlite, userDocumentId } = require('../store');

test('Vercel requires durable Firebase credentials instead of temporary SQLite storage', async (t) => {
  const originalEnvironment = {
    VERCEL: process.env.VERCEL,
    FIREBASE_SERVICE_ACCOUNT: process.env.FIREBASE_SERVICE_ACCOUNT,
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS
  };
  t.after(() => {
    Object.entries(originalEnvironment).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });

  process.env.VERCEL = '1';
  delete process.env.FIREBASE_SERVICE_ACCOUNT;
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

  await assert.rejects(
    createStore({ adminEmail: 'admin@example.com', adminPassword: 'test-password' }),
    /Persistent storage is not configured for Vercel/
  );
});

test('SQLite store supports visitor registration, tracking, records, and admin setup', async (t) => {
  const database = initializeSqlite(':memory:');
  t.after(() => database.close());
  const store = createSqliteStore(database);

  await store.initializeAdmin('admin@example.com', 'test-password');
  const admin = await store.getAdminByEmail('admin@example.com');
  assert.ok(bcrypt.compareSync('test-password', admin.password_hash));

  await store.addRouter('192.168.1.25', 'Library');
  await assert.rejects(
    store.addRouter('192.168.1.25', 'Duplicate'),
    (error) => error.code === 'ROUTER_EXISTS'
  );
  const refreshRequestId = await store.requestRouterRefresh('192.168.1.25');
  assert.match(refreshRequestId, /^[0-9a-f-]{36}$/);
  assert.equal((await store.listRouters())[0].refreshRequestId, refreshRequestId);
  await assert.rejects(
    store.requestRouterRefresh('192.168.1.26'),
    (error) => error.code === 'ROUTER_NOT_CONFIGURED'
  );

  const registration = {
    name: 'Test Visitor',
    email: 'visitor@example.com',
    dailyKey: '2025-01-02',
    token: 'test-visitor-token',
    ip: '192.168.1.25'
  };
  const first = await store.createOrGetVisitor(registration);
  assert.equal(first.created, true);
  assert.equal(first.user.name, registration.name);

  const returning = await store.createOrGetVisitor({ ...registration, name: 'Changed Name', token: 'unused-token' });
  assert.equal(returning.created, false);
  assert.equal(returning.user.qr_token, registration.token);
  assert.equal((await store.getUserByEmailDay(registration.email, registration.dailyKey)).current_area, 'Library');
  assert.equal((await store.getUserByToken(registration.token)).current_ip, registration.ip);

  const timeIn = await store.toggleVisit(registration.token, registration.dailyKey);
  assert.equal(timeIn.action, 'time_in');
  const activeUsers = await store.listActiveUsers(registration.dailyKey);
  assert.equal(activeUsers.length, 1);
  assert.equal(activeUsers[0].email, registration.email);
  assert.equal(activeUsers[0].currentArea, 'Library');
  database.prepare("UPDATE visits SET last_seen_at = datetime('now', '-59 seconds') WHERE daily_key = ?")
    .run(registration.dailyKey);
  assert.equal((await store.listActiveUsers(registration.dailyKey))[0].currentArea, 'Library');
  database.prepare("UPDATE visits SET last_seen_at = datetime('now', '-61 seconds') WHERE daily_key = ?")
    .run(registration.dailyKey);
  const staleUsers = await store.listActiveUsers(registration.dailyKey);
  assert.equal(staleUsers[0].currentArea, 'Disconnected');
  assert.equal(staleUsers[0].currentIp, registration.ip);
  const timeOut = await store.toggleVisit(registration.token, registration.dailyKey);
  assert.equal(timeOut.action, 'time_out');

  const records = await store.listRecords('2025-01-03', 'all');
  assert.equal(records.length, 1);
  assert.equal(records[0].name, registration.name);
  assert.ok(records[0].timeOut);
  assert.equal(await store.deleteVisit(timeIn.visitId), true);
  assert.equal(await store.deleteVisit(timeIn.visitId), false);
});

test('user document IDs are stable and do not expose email addresses', () => {
  const first = userDocumentId('visitor@example.com', '2025-01-02', 3);
  assert.equal(first, userDocumentId('visitor@example.com', '2025-01-02', 99));
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(userDocumentId('', null, 3), 'legacy-3');
});

test('router snapshots update linked visitor areas without browser heartbeats', async (t) => {
  const database = initializeSqlite(':memory:');
  t.after(() => database.close());
  const store = createSqliteStore(database);
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date()).map(({ type, value }) => [type, value]));
  const dailyKey = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const device = {
    deviceId: 'a'.repeat(64),
    deviceSuffix: '0001',
    deviceName: 'Test phone',
    ipAddress: '192.168.2.102',
    connectionType: 'Wireless'
  };
  await store.addRouter('192.168.2.1', 'Area 1');
  const registration = await store.createOrGetVisitor({
    name: 'Linked Visitor',
    email: 'linked@example.com',
    dailyKey,
    token: 'linked-visitor-token',
    ip: null
  });
  const visit = await store.toggleVisit(registration.user.qr_token, dailyKey);
  await store.saveRouterSnapshot('192.168.2.1', [device], dailyKey);
  await store.claimVisitorSession('linked@example.com', dailyKey, 'a'.repeat(64));
  await store.bindDeviceToVisitor(device.deviceId, 'linked@example.com', dailyKey, null, 'a'.repeat(64));

  const active = await store.listActiveUsers(dailyKey);
  assert.equal(active.length, 1);
  assert.equal(active[0].currentArea, 'Area 1');
  assert.equal(active[0].currentIp, '192.168.2.102');
  assert.equal((await store.listRouterSnapshots())[0].deviceId, device.deviceId);
  assert.equal((await store.listDeviceBindings())[0].email, 'linked@example.com');

  const secondRegistration = await store.createOrGetVisitor({
    name: 'Second Visitor',
    email: 'second@example.com',
    dailyKey,
    token: 'second-visitor-token',
    ip: null
  });
  const secondVisit = await store.toggleVisit(secondRegistration.user.qr_token, dailyKey);
  await store.claimVisitorSession('second@example.com', dailyKey, 'b'.repeat(64));
  await store.bindDeviceToVisitor(
    device.deviceId,
    'second@example.com',
    dailyKey,
    '192.168.2.1',
    'b'.repeat(64)
  );
  await store.saveRouterSnapshot('192.168.2.1', [{ ...device, ipAddress: '192.168.2.103' }], dailyKey);
  const visitors = await store.listActiveUsers(dailyKey);
  assert.equal(visitors.find((user) => user.id === secondRegistration.user.id).currentIp, '192.168.2.103');

  await assert.rejects(
    store.saveRouterSnapshot('192.168.3.1', [device], dailyKey),
    (error) => error.code === 'ROUTER_NOT_CONFIGURED'
  );
  assert.equal(await store.deleteVisit(visit.visitId), true);
  assert.equal(await store.deleteVisit(secondVisit.visitId), true);
});

test('visitor account lock blocks other browsers until midnight', async (t) => {
  const database = initializeSqlite(':memory:');
  t.after(() => database.close());
  const store = createSqliteStore(database);
  const today = '2026-12-08';
  const tomorrow = '2026-12-09';
  const firstDevice = {
    deviceId: 'a'.repeat(64),
    deviceSuffix: '0001',
    deviceName: 'First phone',
    ipAddress: '192.168.2.102',
    connectionType: 'Wireless'
  };
  const secondDevice = {
    deviceId: 'b'.repeat(64),
    deviceSuffix: '0002',
    deviceName: 'Second phone',
    ipAddress: '192.168.2.103',
    connectionType: 'Wireless'
  };
  await store.addRouter('192.168.2.1', 'Area 1');
  await store.saveRouterSnapshot('192.168.2.1', [firstDevice, secondDevice], today);

  await store.claimVisitorSession('visitor@example.com', today, 'c'.repeat(64));
  assert.equal(await store.getVisitorSessionClientId('visitor@example.com', today), 'c'.repeat(64));
  await assert.rejects(
    store.claimVisitorSession('visitor@example.com', today, 'd'.repeat(64)),
    (error) => error.code === 'VISITOR_SESSION_ACTIVE'
  );
  await store.bindDeviceToVisitor(firstDevice.deviceId, 'visitor@example.com', today, '192.168.2.1', 'c'.repeat(64));
  await assert.rejects(
    store.bindDeviceToVisitor(secondDevice.deviceId, 'visitor@example.com', today, '192.168.2.1', 'd'.repeat(64)),
    (error) => error.code === 'VISITOR_SESSION_ACTIVE'
  );

  await store.bindDeviceToVisitor(secondDevice.deviceId, 'visitor@example.com', today, '192.168.2.1', 'c'.repeat(64));
  assert.deepEqual(
    (await store.listDeviceBindingIdsForVisitor('visitor@example.com')).sort(),
    [firstDevice.deviceId, secondDevice.deviceId].sort()
  );

  await store.claimVisitorSession('visitor@example.com', tomorrow, 'e'.repeat(64));
  assert.equal(await store.getVisitorSessionClientId('visitor@example.com', tomorrow), 'e'.repeat(64));
  assert.deepEqual(await store.listDeviceBindingIdsForVisitor('visitor@example.com'), []);
  await store.bindDeviceToVisitor(secondDevice.deviceId, 'visitor@example.com', tomorrow, '192.168.2.1', 'e'.repeat(64));
  assert.deepEqual(await store.listDeviceBindingIdsForVisitor('visitor@example.com'), [secondDevice.deviceId]);
});
