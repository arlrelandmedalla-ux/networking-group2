const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const bcrypt = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');
const {
  createSqliteStore,
  createStore,
  dailyVisitorId,
  initializeSqlite,
  selectEmailVisitorDocument,
  userDocumentId
} = require('../store');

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
  assert.equal(records[0].email, registration.email);
  assert.ok(records[0].timeOut);
  assert.equal(await store.deleteVisit(timeIn.visitId), true);
  assert.equal(await store.deleteVisit(timeIn.visitId), false);
});

test('visitor IDs and QR codes stay stable for a day and reset the next day', async (t) => {
  const database = initializeSqlite(':memory:');
  t.after(() => database.close());
  const store = createSqliteStore(database);
  const firstVisitor = {
    name: 'First Visitor',
    email: 'first@example.com',
    dailyKey: '2025-01-02',
    token: 'first-day-token'
  };
  const first = await store.createOrGetVisitor({ ...firstVisitor, ip: null });
  const sameDayLogin = await store.createOrGetVisitor({
    ...firstVisitor, name: 'Updated Name', token: 'unused-token', ip: null
  });
  assert.equal(first.created, true);
  assert.equal(sameDayLogin.created, false);
  assert.equal(sameDayLogin.user.id, first.user.id);
  assert.equal(sameDayLogin.user.daily_number, 1);
  assert.equal(sameDayLogin.user.qr_token, firstVisitor.token);

  await store.toggleVisit(firstVisitor.token, firstVisitor.dailyKey);
  assert.equal((await store.listActiveUsers(firstVisitor.dailyKey))[0].id, 1);
  await store.toggleVisit(firstVisitor.token, firstVisitor.dailyKey);
  await store.toggleVisit(firstVisitor.token, firstVisitor.dailyKey);
  await store.toggleVisit(firstVisitor.token, firstVisitor.dailyKey);

  const secondVisitor = {
    name: 'Second Visitor',
    email: 'second@example.com',
    dailyKey: firstVisitor.dailyKey,
    token: 'second-token'
  };
  const second = await store.createOrGetVisitor({ ...secondVisitor, ip: null });
  assert.equal(second.user.daily_number, 2);
  await store.toggleVisit(secondVisitor.token, secondVisitor.dailyKey);
  await store.toggleVisit(secondVisitor.token, secondVisitor.dailyKey);

  const nextDayVisitor = await store.createOrGetVisitor({
    ...firstVisitor, dailyKey: '2025-01-03', token: 'next-day-token', ip: null
  });
  assert.equal(nextDayVisitor.user.daily_number, 1);
  assert.notEqual(nextDayVisitor.user.qr_token, first.user.qr_token);
  await store.toggleVisit(nextDayVisitor.user.qr_token, '2025-01-03');
  await store.toggleVisit(nextDayVisitor.user.qr_token, '2025-01-03');

  const firstDayRecords = await store.listRecords('2025-01-04', firstVisitor.dailyKey);
  assert.deepEqual(firstDayRecords.map((record) => record.id).sort(), [1, 1, 2]);
  assert.ok(firstDayRecords.every((record) => record.date === firstVisitor.dailyKey));
  assert.equal(new Set(firstDayRecords.filter((record) => record.id === 1).map((record) => record.visitId)).size, 2);
  const nextDayRecords = await store.listRecords('2025-01-04', '2025-01-03');
  assert.deepEqual(nextDayRecords.map((record) => record.id), [1]);
  assert.equal(nextDayRecords[0].date, '2025-01-03');
});

test('admin-generated guest passes receive unique daily IDs without an email', async (t) => {
  const database = initializeSqlite(':memory:');
  t.after(() => database.close());
  const store = createSqliteStore(database);
  const dailyKey = '2025-01-02';
  const visitor = await store.createOrGetVisitor({
    name: 'Registered Visitor',
    email: 'registered@example.com',
    dailyKey,
    token: 'registered-token',
    ip: null
  });
  const firstGuest = await store.createGuestVisitor({
    name: 'Walk-in One',
    dailyKey,
    token: 'guest-token-one'
  });
  const secondGuest = await store.createGuestVisitor({
    name: 'Walk-in Two',
    dailyKey,
    token: 'guest-token-two'
  });

  assert.equal(visitor.user.daily_number, 1);
  assert.equal(firstGuest.user.daily_number, 2);
  assert.equal(secondGuest.user.daily_number, 3);
  assert.equal(firstGuest.user.email, '');
  assert.equal((await store.getUserByToken(firstGuest.user.qr_token)).name, 'Walk-in One');
  await store.toggleVisit(firstGuest.user.qr_token, dailyKey);
  const activeGuest = (await store.listActiveUsers(dailyKey)).find((user) => user.id === firstGuest.user.daily_number);
  assert.equal(activeGuest.currentArea, 'No phone use');
  assert.equal(activeGuest.currentIp, 'No phone use');
  await store.toggleVisit(firstGuest.user.qr_token, dailyKey);
  const guestRecord = (await store.listRecords(dailyKey, 'all')).find((record) => record.name === 'Walk-in One');
  assert.equal(guestRecord.email, '');
});

test('active tracking uses the daily QR ID instead of the global user ID', () => {
  assert.equal(dailyVisitorId({ id: 22, daily_number: 1 }), 1);
  assert.equal(dailyVisitorId({ id: 22, daily_number: null }), 22);
});

test('email login prefers its existing admin-generated pass when duplicate records exist', () => {
  const document = (data) => ({ data: () => data });
  const mobileRecord = document({ id: 7, daily_number: 7, admin_generated: false });
  const adminPass = document({ id: 6, daily_number: 6, admin_generated: true });

  assert.equal(selectEmailVisitorDocument([mobileRecord, adminPass]), adminPass);
});

test('admin-generated QR history is unique and limited to the requested day', async (t) => {
  const database = initializeSqlite(':memory:');
  t.after(() => database.close());
  const store = createSqliteStore(database);
  const today = '2025-01-02';
  const mobileVisitor = await store.createOrGetVisitor({
    name: 'Mobile Visitor',
    email: 'mobile@example.com',
    dailyKey: today,
    token: 'mobile-token',
    ip: null
  });
  const adminVisitor = await store.createOrGetVisitor({
    name: 'Admin Visitor',
    email: 'admin@example.com',
    dailyKey: today,
    token: 'admin-token',
    ip: null
  });
  const adminGuest = await store.createGuestVisitor({
    name: 'Walk-in Visitor',
    dailyKey: today,
    token: 'guest-token'
  });

  await store.markAdminGeneratedPass(adminVisitor.user);
  await assert.rejects(
    store.markAdminGeneratedPass(adminVisitor.user),
    (error) => error.code === 'EMAIL_ALREADY_USED'
  );
  await store.markAdminGeneratedPass(adminGuest.user);
  assert.deepEqual(
    (await store.listAdminGeneratedPasses(today)).map((user) => user.daily_number),
    [2, 3]
  );
  assert.deepEqual(await store.listAdminGeneratedPasses('2025-01-03'), []);
  assert.equal(mobileVisitor.user.daily_number, 1);
});

test('revoking a generated QR preserves history and reserves its email for the day', async (t) => {
  const database = initializeSqlite(':memory:');
  t.after(() => database.close());
  const store = createSqliteStore(database);
  const dailyKey = '2025-01-02';
  const visitor = await store.createOrGetVisitor({
    name: 'Email Visitor',
    email: 'email-visitor@example.com',
    dailyKey,
    token: 'email-visitor-token',
    ip: null
  });
  await store.markAdminGeneratedPass(visitor.user);
  const visit = await store.toggleVisit(visitor.user.qr_token, dailyKey);

  assert.equal(await store.hasAdminGeneratedEmailPass(visitor.user.email, dailyKey), true);
  assert.equal(await store.revokeAdminGeneratedPass(visitor.user.qr_token, dailyKey), true);
  assert.equal(await store.revokeAdminGeneratedPass(visitor.user.qr_token, dailyKey), true);
  assert.equal((await store.getUserByToken(visitor.user.qr_token)).qr_revoked, 1);
  assert.deepEqual(await store.toggleVisit(visitor.user.qr_token, dailyKey), { code: 'revoked' });
  assert.deepEqual(await store.listAdminGeneratedPasses(dailyKey), []);
  assert.equal((await store.listRecords('2025-01-03', dailyKey))[0].visitId, visit.visitId);
  assert.equal(await store.hasAdminGeneratedEmailPass(visitor.user.email, '2025-01-03'), false);
});

test('existing SQLite visitor rows receive daily IDs on startup', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-area-daily-ids-'));
  const databasePath = path.join(directory, 'tracker.db');
  const legacyDatabase = new DatabaseSync(databasePath);
  legacyDatabase.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      daily_key TEXT,
      qr_token TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1,
      current_ip TEXT,
      current_area TEXT,
      time_in TEXT,
      time_out TEXT,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO users (name, email, daily_key, qr_token) VALUES
      ('First', 'first@example.com', '2025-01-02', 'first-token'),
      ('Second', 'second@example.com', '2025-01-02', 'second-token'),
      ('Next day', 'first@example.com', '2025-01-03', 'next-day-token');
  `);
  legacyDatabase.close();

  const database = initializeSqlite(databasePath);
  t.after(() => {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  assert.deepEqual(
    database.prepare('SELECT id, daily_number FROM users ORDER BY id').all()
      .map((row) => ({ id: row.id, daily_number: row.daily_number })),
    [
      { id: 1, daily_number: 1 },
      { id: 2, daily_number: 2 },
      { id: 3, daily_number: 1 }
    ]
  );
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
  assert.equal(active[0].id, registration.user.daily_number);
  assert.equal((await store.listRouterSnapshots())[0].deviceId, device.deviceId);
  assert.equal((await store.listDeviceBindings())[0].email, 'linked@example.com');

  await store.addRouter('192.168.3.1', 'Area 2');
  await store.saveRouterSnapshot('192.168.3.1', [{ ...device, ipAddress: '192.168.3.102' }], dailyKey);
  const movedVisitor = (await store.listActiveUsers(dailyKey))[0];
  assert.equal(movedVisitor.currentArea, 'Area 2');
  assert.equal(movedVisitor.currentIp, '192.168.3.102');
  database.prepare("UPDATE visits SET last_seen_at = datetime('now', '-2 minutes') WHERE user_id = ?")
    .run(registration.user.id);
  const freshlyObservedVisitor = (await store.listActiveUsers(dailyKey))[0];
  assert.equal(freshlyObservedVisitor.currentArea, 'Area 2');
  assert.equal(freshlyObservedVisitor.currentIp, '192.168.3.102');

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
    store.saveRouterSnapshot('192.168.4.1', [device], dailyKey),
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
  const visitor = await store.createOrGetVisitor({
    name: 'Returning Visitor',
    email: 'visitor@example.com',
    dailyKey: today,
    token: 'visitor-today-token',
    ip: null
  });
  await store.toggleVisit(visitor.user.qr_token, today);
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
  assert.deepEqual(
    (await store.listDeviceBindingIdsForVisitor('visitor@example.com')).sort(),
    [firstDevice.deviceId, secondDevice.deviceId].sort()
  );
  await store.bindDeviceToVisitor(secondDevice.deviceId, 'visitor@example.com', tomorrow, '192.168.2.1', 'e'.repeat(64));
  assert.deepEqual(
    (await store.listDeviceBindingIdsForVisitor('visitor@example.com')).sort(),
    [firstDevice.deviceId, secondDevice.deviceId].sort()
  );
  const nextDayVisitor = await store.createOrGetVisitor({
    name: 'Returning Visitor',
    email: 'visitor@example.com',
    dailyKey: tomorrow,
    token: 'visitor-tomorrow-token',
    ip: null
  });
  await store.toggleVisit(nextDayVisitor.user.qr_token, tomorrow);
  assert.equal((await store.listActiveUsers(tomorrow))[0].currentArea, 'Area 1');
});
