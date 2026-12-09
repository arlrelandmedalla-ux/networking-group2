const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const bcrypt = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');

function userDocumentId(email, dailyKey, id) {
  if (!email || !dailyKey) return `legacy-${id}`;
  return crypto.createHash('sha256').update(`${email}\0${dailyKey}`).digest('hex');
}

function timestamp() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function isUniqueConstraint(error) {
  return error.code === 'SQLITE_CONSTRAINT_UNIQUE' || error.errcode === 2067;
}

function visitorSessionConflict() {
  const error = new Error('This account is currently in use on another device. Please try another account after midnight.');
  error.code = 'VISITOR_SESSION_ACTIVE';
  return error;
}

function visitorSessionDocumentId(email, dailyKey) {
  return crypto.createHash('sha256').update(`${email}\0${dailyKey}`).digest('hex');
}

function timestampMilliseconds(value) {
  if (!value) return NaN;
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(normalized);
}

const appTimeZone = process.env.APP_TIME_ZONE || 'Asia/Manila';
const dayFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: appTimeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

function currentDayKey(date) {
  const parts = Object.fromEntries(dayFormatter.formatToParts(date)
    .filter((part) => part.type !== 'literal')
    .map((part) => [part.type, Number(part.value)]));
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function dailyVisitorNumberMap(users) {
  const numbers = new Map();
  const orderedUsers = [...users].sort((left, right) => (
    String(left.daily_key || '').localeCompare(String(right.daily_key || ''))
    || Number(left.id) - Number(right.id)
  ));
  let currentDay = null;
  let nextNumber = 0;
  orderedUsers.forEach((user) => {
    if (!user.daily_key) {
      numbers.set(user.id, user.id);
      return;
    }
    if (user.daily_key !== currentDay) {
      currentDay = user.daily_key;
      nextNumber = 0;
    }
    const number = Number.isSafeInteger(user.daily_number) && user.daily_number > 0
      ? user.daily_number
      : nextNumber + 1;
    numbers.set(user.id, number);
    nextNumber = Math.max(nextNumber, number);
  });
  return numbers;
}

function dailyVisitorId(user) {
  return Number.isSafeInteger(user.daily_number) && user.daily_number > 0
    ? user.daily_number
    : user.id;
}

function selectEmailVisitorDocument(documents) {
  return [...documents].sort((left, right) => {
    const leftUser = left.data();
    const rightUser = right.data();
    return Number(rightUser.admin_generated === true) - Number(leftUser.admin_generated === true)
      || dailyVisitorId(leftUser) - dailyVisitorId(rightUser)
      || Number(leftUser.id) - Number(rightUser.id);
  })[0] || null;
}

function initializeSqlite(databasePath = process.env.SQLITE_DATABASE_PATH
  || (process.env.VERCEL ? '/tmp/tracker.db' : path.join(__dirname, 'tracker.db'))) {
  const database = new DatabaseSync(databasePath);

  database.exec('PRAGMA journal_mode = WAL');
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      daily_key TEXT,
      daily_number INTEGER,
      admin_generated INTEGER NOT NULL DEFAULT 0,
      qr_revoked INTEGER NOT NULL DEFAULT 0,
      qr_token TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1,
      current_ip TEXT,
      current_area TEXT,
      time_in TEXT,
      time_out TEXT,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS routers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip_address TEXT NOT NULL UNIQUE,
      area_name TEXT NOT NULL,
      pairing_url TEXT,
      pairing_updated_at TEXT,
      refresh_request_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      daily_key TEXT NOT NULL,
      current_ip TEXT,
      current_area TEXT,
      time_in TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      time_out TEXT,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      legacy_user_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS device_bindings (
      device_id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      device_suffix TEXT NOT NULL,
      device_name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS visitor_session_locks (
      email TEXT NOT NULL,
      daily_key TEXT NOT NULL,
      client_id TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (email, daily_key)
    );
    CREATE TABLE IF NOT EXISTS router_snapshots (
      router_ip TEXT PRIMARY KEY,
      area_name TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      devices_json TEXT NOT NULL
    );
  `);

  const userColumns = database.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
  if (!userColumns.includes('email')) database.exec("ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ''");
  if (!userColumns.includes('daily_key')) database.exec('ALTER TABLE users ADD COLUMN daily_key TEXT');
  if (!userColumns.includes('daily_number')) database.exec('ALTER TABLE users ADD COLUMN daily_number INTEGER');
  if (!userColumns.includes('admin_generated')) database.exec('ALTER TABLE users ADD COLUMN admin_generated INTEGER NOT NULL DEFAULT 0');
  if (!userColumns.includes('qr_revoked')) database.exec('ALTER TABLE users ADD COLUMN qr_revoked INTEGER NOT NULL DEFAULT 0');
  if (!userColumns.includes('time_in')) database.exec('ALTER TABLE users ADD COLUMN time_in TEXT');
  if (!userColumns.includes('time_out')) database.exec('ALTER TABLE users ADD COLUMN time_out TEXT');
  database.exec(`
    UPDATE users AS current_user
    SET daily_number = (
      SELECT COUNT(*)
      FROM users AS earlier_user
      WHERE earlier_user.daily_key = current_user.daily_key
        AND earlier_user.id <= current_user.id
    )
    WHERE current_user.daily_key IS NOT NULL AND current_user.daily_number IS NULL
  `);
  const routerColumns = database.prepare('PRAGMA table_info(routers)').all().map((column) => column.name);
  if (!routerColumns.includes('pairing_url')) database.exec('ALTER TABLE routers ADD COLUMN pairing_url TEXT');
  if (!routerColumns.includes('pairing_updated_at')) database.exec('ALTER TABLE routers ADD COLUMN pairing_updated_at TEXT');
  if (!routerColumns.includes('refresh_request_id')) database.exec('ALTER TABLE routers ADD COLUMN refresh_request_id TEXT');
  const visitColumns = database.prepare('PRAGMA table_info(visits)').all().map((column) => column.name);
  if (!visitColumns.includes('legacy_user_id')) database.exec('ALTER TABLE visits ADD COLUMN legacy_user_id INTEGER');
  if (!visitColumns.includes('last_seen_at')) {
    database.exec('ALTER TABLE visits ADD COLUMN last_seen_at TEXT');
    database.exec('UPDATE visits SET last_seen_at = COALESCE(time_out, time_in, CURRENT_TIMESTAMP) WHERE last_seen_at IS NULL');
  }
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_daily_key
    ON users (email, daily_key)
    WHERE email <> '' AND daily_key IS NOT NULL
  `);
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_daily_number_per_day
    ON users (daily_key, daily_number)
    WHERE daily_key IS NOT NULL AND daily_number IS NOT NULL
  `);
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS visits_one_open_per_user_day
    ON visits (user_id, daily_key)
    WHERE time_out IS NULL
  `);
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS visits_legacy_user_id
    ON visits (legacy_user_id)
    WHERE legacy_user_id IS NOT NULL
  `);

  const legacyUsers = database.prepare(`
    SELECT id, daily_key, current_ip, current_area, time_in, time_out
    FROM users
    WHERE (time_in IS NOT NULL OR time_out IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM visits WHERE visits.legacy_user_id = users.id)
  `).all();
  const insertLegacyVisit = database.prepare(`
    INSERT INTO visits (user_id, daily_key, current_ip, current_area, time_in, time_out, legacy_user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  legacyUsers.forEach((user) => {
    const time = user.time_in || user.time_out;
    const dailyKey = user.daily_key || currentDayKey(new Date(`${time.replace(' ', 'T')}Z`));
    insertLegacyVisit.run(
      user.id,
      dailyKey,
      user.current_ip,
      user.current_area,
      time,
      user.time_out,
      user.id
    );
  });

  return database;
}

function createSqliteStore(database) {
  function getAreaForIp(ip) {
    const router = database.prepare('SELECT area_name FROM routers WHERE ip_address = ?').get(ip);
    return router ? router.area_name : 'Unmapped';
  }

  function updateVisitorLocation(userId, dailyKey, ip) {
    const area = getAreaForIp(ip);
    database.prepare(`
      UPDATE users SET current_ip = ?, current_area = ?, last_seen_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(ip, area, userId);
    database.prepare(`
      UPDATE visits SET current_ip = ?, current_area = ?, last_seen_at = CURRENT_TIMESTAMP
      WHERE user_id = ? AND daily_key = ? AND time_out IS NULL
    `).run(ip, area, userId, dailyKey);
    return area;
  }

  function updateBoundVisitorLocation(email, dailyKey, ip, area) {
    const user = database.prepare(`
      SELECT id FROM users WHERE email = ? AND daily_key = ?
    `).get(email, dailyKey);
    if (!user) return;
    database.prepare(`
      UPDATE users SET current_ip = ?, current_area = ?, last_seen_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(ip, area, user.id);
    database.prepare(`
      UPDATE visits SET current_ip = ?, current_area = ?, last_seen_at = CURRENT_TIMESTAMP
      WHERE user_id = ? AND daily_key = ? AND time_out IS NULL
    `).run(ip, area, user.id, dailyKey);
  }

  return {
    kind: 'sqlite',
    async initializeAdmin(email, password) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ADMIN_EMAIL must be a valid email address.');
      let admin = database.prepare('SELECT id FROM admins WHERE username = ?').get(email);
      if (!admin) {
        admin = database.prepare('SELECT id FROM admins ORDER BY id LIMIT 1').get();
        if (admin) {
          database.prepare('UPDATE admins SET username = ? WHERE id = ?').run(email, admin.id);
        } else if (password) {
          const result = database.prepare('INSERT INTO admins (username, password_hash) VALUES (?, ?)')
            .run(email, bcrypt.hashSync(password, 12));
          admin = { id: result.lastInsertRowid };
          console.log(`Created admin "${email}".`);
        } else {
          console.warn('ADMIN_PASSWORD is not set; admin login is disabled until it is configured.');
        }
      }
      if (admin && password) {
        database.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 12), admin.id);
      }
    },
    getAreaForIp,
    updateVisitorLocation: async (...args) => updateVisitorLocation(...args),
    async createOrGetVisitor({ name, email, dailyKey, token, ip }) {
      const area = getAreaForIp(ip);
      let user;
      let created = false;
      database.exec('BEGIN IMMEDIATE');
      try {
        user = database.prepare(`
          SELECT id, name, email, qr_token, daily_number, daily_key FROM users WHERE email = ? AND daily_key = ?
        `).get(email, dailyKey);
        if (!user) {
          const dailyNumber = database.prepare(`
            SELECT COALESCE(MAX(daily_number), 0) + 1 AS nextNumber
            FROM users WHERE daily_key = ?
          `).get(dailyKey).nextNumber;
          const result = database.prepare(`
            INSERT INTO users (name, email, daily_key, daily_number, qr_token, current_ip, current_area)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(name, email, dailyKey, dailyNumber, token, ip, area);
          user = {
            id: result.lastInsertRowid,
            daily_number: dailyNumber,
            name,
            email,
            qr_token: token,
            daily_key: dailyKey
          };
          created = true;
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        if (!isUniqueConstraint(error)) throw error;
        user = database.prepare(`
          SELECT id, name, email, qr_token, daily_number, daily_key FROM users WHERE email = ? AND daily_key = ?
        `).get(email, dailyKey);
        if (!user) throw error;
      }
      if (ip) updateVisitorLocation(user.id, dailyKey, ip);
      return { user, created };
    },
    async createGuestVisitor({ name, dailyKey, token }) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const dailyNumber = database.prepare(`
          SELECT COALESCE(MAX(daily_number), 0) + 1 AS nextNumber
          FROM users WHERE daily_key = ?
        `).get(dailyKey).nextNumber;
        const result = database.prepare(`
          INSERT INTO users (name, email, daily_key, daily_number, qr_token)
          VALUES (?, '', ?, ?, ?)
        `).run(name, dailyKey, dailyNumber, token);
        const user = {
          id: result.lastInsertRowid,
          daily_number: dailyNumber,
          name,
          email: '',
          daily_key: dailyKey,
          qr_token: token
        };
        database.exec('COMMIT');
        return { user, created: true };
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    async markAdminGeneratedPass(user) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const existing = database.prepare(`
          SELECT email, admin_generated FROM users WHERE id = ? AND daily_key = ?
        `).get(user.id, user.daily_key);
        if (!existing) throw new Error('Generated visitor pass was not found for this day.');
        if (existing.email && existing.admin_generated) {
          const error = new Error('This email has already been used to generate a QR code today.');
          error.code = 'EMAIL_ALREADY_USED';
          throw error;
        }
        database.prepare(`
          UPDATE users SET admin_generated = 1 WHERE id = ? AND daily_key = ?
        `).run(user.id, user.daily_key);
        database.exec('COMMIT');
        return { ...user, admin_generated: 1 };
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    async listAdminGeneratedPasses(dailyKey) {
      return database.prepare(`
        SELECT id, daily_number, name, email, daily_key, qr_token
        FROM users
        WHERE daily_key = ? AND admin_generated = 1 AND qr_revoked = 0
        ORDER BY daily_number, id
      `).all(dailyKey);
    },
    async hasAdminGeneratedEmailPass(email, dailyKey) {
      return Boolean(database.prepare(`
        SELECT 1 FROM users
        WHERE email = ? AND daily_key = ? AND admin_generated = 1
      `).get(email, dailyKey));
    },
    async revokeAdminGeneratedPass(token, dailyKey) {
      const result = database.prepare(`
        UPDATE users SET qr_revoked = 1
        WHERE qr_token = ? AND daily_key = ? AND admin_generated = 1
      `).run(token, dailyKey);
      return result.changes > 0 || Boolean(database.prepare(`
        SELECT 1 FROM users
        WHERE qr_token = ? AND daily_key = ? AND admin_generated = 1 AND qr_revoked = 1
      `).get(token, dailyKey));
    },
    async getUserByToken(token) {
      return database.prepare('SELECT * FROM users WHERE qr_token = ?').get(token) || null;
    },
    async getUserByEmailDay(email, dailyKey) {
      return database.prepare('SELECT * FROM users WHERE email = ? AND daily_key = ?').get(email, dailyKey) || null;
    },
    async toggleVisit(token, dailyKey) {
      const user = database.prepare('SELECT id, name, daily_key, current_ip, current_area, qr_revoked FROM users WHERE qr_token = ?').get(token);
      if (!user) return { code: 'not_found' };
      if (user.daily_key !== dailyKey) return { code: 'expired' };
      if (user.qr_revoked) return { code: 'revoked' };

      database.exec('BEGIN IMMEDIATE');
      try {
        const openVisit = database.prepare(`
          SELECT id FROM visits WHERE user_id = ? AND daily_key = ? AND time_out IS NULL
        `).get(user.id, user.daily_key);
        if (openVisit) {
          database.prepare('UPDATE visits SET time_out = CURRENT_TIMESTAMP WHERE id = ?').run(openVisit.id);
          database.exec('COMMIT');
          return { action: 'time_out', visitId: openVisit.id, name: user.name };
        }
        const visit = database.prepare(`
          INSERT INTO visits (user_id, daily_key, current_ip, current_area, time_in, last_seen_at)
          VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        `).run(user.id, user.daily_key, user.current_ip, user.current_area);
        database.exec('COMMIT');
        return { action: 'time_in', visitId: visit.lastInsertRowid, name: user.name, status: 201 };
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    async getAdminByEmail(email) {
      return database.prepare('SELECT id, password_hash FROM admins WHERE username = ?').get(email) || null;
    },
    async listRouters() {
      return database.prepare(`SELECT id, ip_address AS ipAddress, area_name AS areaName,
        pairing_url AS pairingUrl, pairing_updated_at AS pairingUpdatedAt,
        refresh_request_id AS refreshRequestId FROM routers ORDER BY id`).all();
    },
    async requestRouterRefresh(ipAddress) {
      const requestId = crypto.randomUUID();
      const result = database.prepare('UPDATE routers SET refresh_request_id = ? WHERE ip_address = ?')
        .run(requestId, ipAddress);
      if (!result.changes) {
        const error = new Error('The refresh request refers to an unconfigured router.');
        error.code = 'ROUTER_NOT_CONFIGURED';
        throw error;
      }
      return requestId;
    },
    async updateRouterPairingUrl(ipAddress, pairingUrl) {
      const result = database.prepare(`UPDATE routers SET pairing_url = ?, pairing_updated_at = ?
        WHERE ip_address = ?`).run(pairingUrl, timestamp(), ipAddress);
      if (!result.changes) {
        const error = new Error('The pairing URL refers to an unconfigured router.');
        error.code = 'ROUTER_NOT_CONFIGURED';
        throw error;
      }
    },
    async addRouter(ipAddress, areaName) {
      try {
        const result = database.prepare('INSERT INTO routers (ip_address, area_name) VALUES (?, ?)').run(ipAddress, areaName);
        return { id: result.lastInsertRowid, ipAddress, areaName };
      } catch (error) {
        if (isUniqueConstraint(error)) {
          const duplicate = new Error('That router IP is already configured.');
          duplicate.code = 'ROUTER_EXISTS';
          throw duplicate;
        }
        throw error;
      }
    },
    async deleteRouter(id) {
      const router = database.prepare('SELECT ip_address FROM routers WHERE id = ?').get(id);
      if (router) database.prepare('DELETE FROM router_snapshots WHERE router_ip = ?').run(router.ip_address);
      database.prepare('DELETE FROM routers WHERE id = ?').run(id);
    },
    async saveRouterSnapshot(routerIp, devices, dailyKey) {
      const router = database.prepare('SELECT area_name FROM routers WHERE ip_address = ?').get(routerIp);
      if (!router) {
        const error = new Error('The collector submitted an unconfigured router IP.');
        error.code = 'ROUTER_NOT_CONFIGURED';
        throw error;
      }
      const observedAt = new Date().toISOString();
      database.prepare(`
        INSERT INTO router_snapshots (router_ip, area_name, observed_at, devices_json)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(router_ip) DO UPDATE SET
          area_name = excluded.area_name,
          observed_at = excluded.observed_at,
          devices_json = excluded.devices_json
      `).run(routerIp, router.area_name, observedAt, JSON.stringify(devices));
      const bindingForDevice = database.prepare('SELECT email FROM device_bindings WHERE device_id = ?');
      devices.forEach((device) => {
        const binding = bindingForDevice.get(device.deviceId);
        if (binding) updateBoundVisitorLocation(binding.email, dailyKey, device.ipAddress, router.area_name);
      });
      return { routerIp, areaName: router.area_name, observedAt, deviceCount: devices.length };
    },
    async listRouterSnapshots() {
      const snapshots = database.prepare(`
        SELECT router_ip AS routerIp, area_name AS areaName, observed_at AS observedAt, devices_json AS devicesJson
        FROM router_snapshots ORDER BY router_ip
      `).all();
      return snapshots.flatMap((snapshot) => JSON.parse(snapshot.devicesJson).map((device) => ({
        ...device,
        routerIp: snapshot.routerIp,
        areaName: snapshot.areaName,
        observedAt: snapshot.observedAt
      })));
    },
    async listRouterSnapshotStatuses() {
      return database.prepare(`
        SELECT routers.ip_address AS ipAddress, router_snapshots.observed_at AS observedAt
        FROM routers LEFT JOIN router_snapshots ON router_snapshots.router_ip = routers.ip_address
        ORDER BY routers.id
      `).all();
    },
    async listDeviceBindings() {
      return database.prepare(`
        SELECT device_id AS deviceId, email, device_suffix AS deviceSuffix,
          device_name AS deviceName, created_at AS createdAt
        FROM device_bindings ORDER BY email, device_name
      `).all();
    },
    async listDeviceBindingIdsForVisitor(email) {
      return database.prepare('SELECT device_id AS deviceId FROM device_bindings WHERE email = ?')
        .all(email)
        .map((binding) => binding.deviceId);
    },
    async getVisitorSessionClientId(email, dailyKey) {
      return database.prepare(`
        SELECT client_id AS clientId FROM visitor_session_locks
        WHERE email = ? AND daily_key = ?
      `).get(email, dailyKey)?.clientId || null;
    },
    async claimVisitorSession(email, dailyKey, clientId) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const existingLock = database.prepare(`
          SELECT client_id FROM visitor_session_locks WHERE email = ? AND daily_key = ?
        `).get(email, dailyKey);
        if (existingLock && existingLock.client_id !== clientId) throw visitorSessionConflict();
        if (!existingLock) {
          database.prepare(`
            INSERT INTO visitor_session_locks (email, daily_key, client_id)
            VALUES (?, ?, ?)
          `).run(email, dailyKey, clientId);
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    async bindDeviceToVisitor(deviceId, email, dailyKey, routerIp, clientId) {
      const snapshots = database.prepare(`
        SELECT devices_json, observed_at, area_name FROM router_snapshots
        ${routerIp ? 'WHERE router_ip = ? AND' : 'WHERE'}
        datetime(observed_at) >= datetime('now', '-60 seconds')
      `).all(...(routerIp ? [routerIp] : []));
      const snapshot = snapshots.find((item) => JSON.parse(item.devices_json).some((device) => device.deviceId === deviceId));
      if (!snapshot) {
        const error = new Error('That device is not currently connected to a configured router.');
        error.code = 'DEVICE_NOT_ONLINE';
        throw error;
      }
      const device = JSON.parse(snapshot.devices_json).find((item) => item.deviceId === deviceId);
      database.exec('BEGIN IMMEDIATE');
      try {
        const existingLock = database.prepare(`
          SELECT client_id FROM visitor_session_locks WHERE email = ? AND daily_key = ?
        `).get(email, dailyKey);
        if (!existingLock || existingLock.client_id !== clientId) throw visitorSessionConflict();
        database.prepare(`
          INSERT INTO device_bindings (device_id, email, device_suffix, device_name)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(device_id) DO UPDATE SET email = excluded.email
        `).run(deviceId, email, device.deviceSuffix, device.deviceName);
        updateBoundVisitorLocation(email, dailyKey, device.ipAddress, snapshot.area_name);
        database.exec('COMMIT');
        return {
          deviceId,
          email,
          areaName: snapshot.area_name,
          deviceSuffix: device.deviceSuffix,
          deviceName: device.deviceName
        };
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    async deleteDeviceBinding(deviceId) {
      const result = database.prepare('DELETE FROM device_bindings WHERE device_id = ?').run(deviceId);
      return Boolean(result.changes);
    },
    async listActiveUsers(dailyKey, routerDevices, routerSnapshotsFresh = false) {
      const users = database.prepare(`
        SELECT users.id AS userId, COALESCE(users.daily_number, users.id) AS id,
          users.name, users.email, visits.current_area AS currentArea,
          visits.current_ip AS currentIp, visits.last_seen_at AS lastSeenAt,
          visits.time_in AS timeIn, visits.time_out AS timeOut
        FROM visits JOIN users ON users.id = visits.user_id
        WHERE visits.daily_key = ? AND visits.time_out IS NULL ORDER BY visits.id
      `).all(dailyKey);
      const deviceEmails = new Map(database.prepare('SELECT device_id, email FROM device_bindings').all()
        .map((binding) => [binding.device_id, binding.email]));
      const visitorEmailsWithDevices = new Set(deviceEmails.values());
      const latestLocations = new Map();
      const devices = routerDevices || database.prepare(`
        SELECT area_name AS areaName, observed_at AS observedAt, devices_json AS devicesJson
        FROM router_snapshots ORDER BY observed_at, router_ip
      `).all().flatMap((snapshot) => JSON.parse(snapshot.devicesJson).map((device) => ({
        ...device,
        areaName: snapshot.areaName,
        observedAt: snapshot.observedAt
      })));
      devices.forEach((device) => {
        const email = deviceEmails.get(device.deviceId);
        if (!email) return;
        const observedAt = timestampMilliseconds(device.observedAt);
        const current = latestLocations.get(email);
        if (!current || observedAt >= current.observedAt) {
          latestLocations.set(email, {
            areaName: device.areaName,
            ipAddress: device.ipAddress,
            observedAt
          });
        }
      });
      return users.map((user) => {
        const location = latestLocations.get(user.email);
        const lastSeenAt = location ? new Date(location.observedAt).toISOString() : user.lastSeenAt;
        const lastSeen = timestampMilliseconds(lastSeenAt);
        const currentIp = location?.ipAddress || user.currentIp;
        const noPhoneInUse = !user.email;
        const isDisconnected = currentIp && (
          (!Number.isFinite(lastSeen) || Date.now() - lastSeen > 60000)
          || (routerSnapshotsFresh && visitorEmailsWithDevices.has(user.email) && !location)
        );
        return {
          id: user.id,
          name: user.name,
          email: user.email,
          currentArea: noPhoneInUse
            ? 'No phone use'
            : !currentIp
            ? 'Waiting for phone pairing'
            : isDisconnected ? 'Disconnected' : location?.areaName || user.currentArea,
          currentIp: noPhoneInUse ? 'No phone use' : currentIp,
          timeIn: user.timeIn,
          timeOut: user.timeOut
        };
      });
    },
    async listRecords(today, date) {
      const query = `
        SELECT users.daily_number AS id, visits.id AS visitId, users.name, users.email,
          visits.daily_key AS date,
          visits.current_area AS currentArea, visits.current_ip AS currentIp,
          visits.time_in AS timeIn, visits.time_out AS timeOut
        FROM visits JOIN users ON users.id = visits.user_id
        WHERE (visits.time_out IS NOT NULL OR visits.daily_key < ?)
        ${date === 'all' ? '' : 'AND visits.daily_key = ?'}
        ORDER BY visits.id DESC
      `;
      return date === 'all'
        ? database.prepare(query).all(today)
        : database.prepare(query).all(today, date);
    },
    async deleteVisit(id) {
      const result = database.prepare('DELETE FROM visits WHERE id = ?').run(id);
      return Boolean(result.changes);
    }
  };
}

async function createFirestoreStore() {
  const { applicationDefault, cert, getApps, initializeApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  let credential = applicationDefault();
  let projectId = process.env.FIREBASE_PROJECT_ID;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    let serviceAccount;
    try {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    } catch (error) {
      throw new Error(`FIREBASE_SERVICE_ACCOUNT must be valid JSON: ${error.message}`);
    }
    if (serviceAccount.private_key) serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    projectId = projectId || serviceAccount.project_id;
    credential = cert(serviceAccount);
  }
  if (!projectId && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    throw new Error('Set FIREBASE_PROJECT_ID or provide a Firebase service account.');
  }
  const options = { credential };
  if (projectId) options.projectId = projectId;
  const firebaseApp = getApps().find((item) => item.name === 'qr-area-tracker')
    || initializeApp(options, 'qr-area-tracker');
  const firestore = getFirestore(firebaseApp);
  const users = firestore.collection('users');
  const visits = firestore.collection('visits');
  const routers = firestore.collection('routers');
  const admins = firestore.collection('admins');
  const deviceBindings = firestore.collection('device_bindings');
  const visitorSessionLocks = firestore.collection('visitor_session_locks');
  const routerSnapshots = firestore.collection('router_snapshots');
  const openVisitMarkers = firestore.collection('_open_visits');
  const counters = firestore.collection('_counters');

  async function ensureDailyNumber(userRef) {
    return firestore.runTransaction(async (transaction) => {
      const currentSnapshot = await transaction.get(userRef);
      if (!currentSnapshot.exists) return null;
      const user = currentSnapshot.data();
      if (Number.isSafeInteger(user.daily_number) && user.daily_number > 0) return user;

      const counterRef = counters.doc(`visitors-${user.daily_key}`);
      const [dailyUsersSnapshot, counterSnapshot] = await Promise.all([
        transaction.get(users.where('daily_key', '==', user.daily_key)),
        transaction.get(counterRef)
      ]);
      const dailyUsers = dailyUsersSnapshot.docs.map((document) => document.data());
      const dailyNumbers = dailyVisitorNumberMap(dailyUsers);
      const dailyNumber = dailyNumbers.get(user.id);
      const storedNextNumber = counterSnapshot.exists ? Number(counterSnapshot.data().nextId) : 1;
      const nextNumber = Math.max(
        1,
        ...[...dailyNumbers.values()].map((number) => number + 1),
        Number.isSafeInteger(storedNextNumber) ? storedNextNumber : 1
      );
      transaction.update(userRef, { daily_number: dailyNumber });
      transaction.set(counterRef, { nextId: nextNumber });
      return { ...user, daily_number: dailyNumber };
    });
  }

  async function nextId(transaction, collectionName) {
    const ref = counters.doc(collectionName);
    const snapshot = await transaction.get(ref);
    const id = snapshot.exists ? Number(snapshot.data().nextId) : 1;
    transaction.set(ref, { nextId: id + 1 });
    return id;
  }

  async function getUserById(id) {
    const result = await users.where('id', '==', Number(id)).limit(1).get();
    return result.empty ? null : result.docs[0];
  }

  async function getUserByToken(token) {
    const result = await users.where('qr_token', '==', token).limit(1).get();
    return result.empty ? null : result.docs[0].data();
  }

  async function getAreaForIp(ip) {
    if (!ip) return 'Unmapped';
    const router = await routers.doc(ip).get();
    return router.exists ? router.data().area_name : 'Unmapped';
  }

  async function updateBoundVisitorLocation(email, dailyKey, ip, area) {
    const result = await users.where('email_daily_key', '==', `${email}|${dailyKey}`).limit(1).get();
    if (result.empty) return;
    const user = result.docs[0];
    const userData = user.data();
    const openKey = `${userData.id}|${dailyKey}`;
    const openVisits = await visits.where('open_user_day_key', '==', openKey).get();
    const batch = firestore.batch();
    batch.update(user.ref, { current_ip: ip, current_area: area, last_seen_at: timestamp() });
    openVisits.docs.forEach((visit) => batch.update(visit.ref, {
      current_ip: ip,
      current_area: area,
      last_seen_at: timestamp()
    }));
    await batch.commit();
  }

  async function initializeAdmin(email, password) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ADMIN_EMAIL must be a valid email address.');
    const ref = admins.doc(email);
    let snapshot = await ref.get();
    if (!snapshot.exists) {
      const existing = await admins.limit(1).get();
      if (!existing.empty) {
        const oldAdmin = existing.docs[0];
        await ref.set({ ...oldAdmin.data(), username: email });
        if (oldAdmin.id !== email) await oldAdmin.ref.delete();
        snapshot = await ref.get();
      }
    }
    if (!snapshot.exists && password) {
      const passwordHash = bcrypt.hashSync(password, 12);
      await firestore.runTransaction(async (transaction) => {
        const current = await transaction.get(ref);
        if (current.exists) return;
        const id = await nextId(transaction, 'admins');
        transaction.create(ref, { id, username: email, password_hash: passwordHash });
      });
      console.log(`Created admin "${email}".`);
      snapshot = await ref.get();
    }
    if (!snapshot.exists) {
      console.warn('ADMIN_PASSWORD is not set; admin login is disabled until it is configured.');
    } else if (password) {
      await ref.update({ password_hash: bcrypt.hashSync(password, 12) });
    }
  }

  async function importFromSqlite(sourcePath) {
    const source = new DatabaseSync(sourcePath);
    let rows;
    try {
      rows = {
        users: source.prepare('SELECT * FROM users ORDER BY id').all().map((user) => ({
          ...user,
          email_daily_key: user.email && user.daily_key ? `${user.email}|${user.daily_key}` : null
        })),
        visits: source.prepare('SELECT * FROM visits ORDER BY id').all().map((visit) => ({
          ...visit,
          open_user_day_key: visit.time_out ? null : `${visit.user_id}|${visit.daily_key}`
        })),
        routers: source.prepare('SELECT * FROM routers ORDER BY id').all(),
        admins: source.prepare('SELECT * FROM admins ORDER BY id').all()
      };
    } finally {
      source.close();
    }

    const definitions = [
      { name: 'users', collection: users, docs: rows.users, id: (user) => userDocumentId(user.email, user.daily_key, user.id) },
      { name: 'visits', collection: visits, docs: rows.visits, id: (visit) => String(visit.id) },
      {
        name: '_open_visits',
        collection: openVisitMarkers,
        docs: rows.visits.filter((visit) => !visit.time_out).map((visit) => ({
          visitId: visit.id,
          userId: visit.user_id,
          dailyKey: visit.daily_key
        })),
        id: (visit) => `${visit.userId}|${visit.dailyKey}`
      },
      { name: 'routers', collection: routers, docs: rows.routers, id: (router) => router.ip_address },
      { name: 'admins', collection: admins, docs: rows.admins, id: (admin) => admin.username }
    ];
    const snapshots = await Promise.all(definitions.map((definition) => definition.collection.get()));
    const writes = [];

    definitions.forEach((definition, index) => {
      const expected = new Map(definition.docs.map((document) => [definition.id(document), document]));
      snapshots[index].docs.forEach((existing) => {
        const document = expected.get(existing.id);
        if (!document || !isDeepStrictEqual(existing.data(), document)) {
          throw new Error('Firestore has conflicting data; migration stopped without overwriting existing documents.');
        }
        expected.delete(existing.id);
      });
      expected.forEach((document, id) => writes.push({
        ref: definition.collection.doc(id),
        document
      }));
    });

    const nextIds = {
      users: rows.users.reduce((max, user) => Math.max(max, user.id), 0) + 1,
      visits: rows.visits.reduce((max, visit) => Math.max(max, visit.id), 0) + 1,
      routers: rows.routers.reduce((max, router) => Math.max(max, router.id), 0) + 1,
      admins: rows.admins.reduce((max, admin) => Math.max(max, admin.id), 0) + 1
    };
    const counterSnapshots = await Promise.all(Object.keys(nextIds).map((name) => counters.doc(name).get()));
    Object.keys(nextIds).forEach((name, index) => {
      const current = counterSnapshots[index].exists ? Number(counterSnapshots[index].data().nextId) : 1;
      if (!Number.isSafeInteger(current) || current < nextIds[name]) {
        writes.push({ ref: counters.doc(name), document: { nextId: nextIds[name] } });
      }
    });

    for (let offset = 0; offset < writes.length; offset += 450) {
      const batch = firestore.batch();
      writes.slice(offset, offset + 450).forEach(({ ref, document }) => batch.set(ref, document));
      await batch.commit();
    }

    return {
      users: rows.users.length,
      visits: rows.visits.length,
      routers: rows.routers.length,
      admins: rows.admins.length,
      alreadyPresent: writes.length === 0
    };
  }

  return {
    kind: 'firestore',
    initializeAdmin,
    importFromSqlite,
    getAreaForIp,
    async updateVisitorLocation(userId, dailyKey, ip) {
      const area = await getAreaForIp(ip);
      const user = await getUserById(userId);
      if (!user) return area;
      const openKey = `${userId}|${dailyKey}`;
      const openVisits = await visits.where('open_user_day_key', '==', openKey).get();
      const batch = firestore.batch();
      batch.update(user.ref, { current_ip: ip, current_area: area, last_seen_at: timestamp() });
      openVisits.docs.forEach((visit) => batch.update(visit.ref, {
        current_ip: ip,
        current_area: area,
        last_seen_at: timestamp()
      }));
      await batch.commit();
      return area;
    },
    async createOrGetVisitor({ name, email, dailyKey, token, ip }) {
      const area = await getAreaForIp(ip);
      const ref = users.doc(userDocumentId(email, dailyKey));
      const emailDailyKey = `${email}|${dailyKey}`;
      const result = await firestore.runTransaction(async (transaction) => {
        const existing = await transaction.get(ref);
        const matchingEmailSnapshot = await transaction.get(
          users.where('email_daily_key', '==', emailDailyKey)
        );
        const matchingEmailDocuments = [...matchingEmailSnapshot.docs];
        if (existing.exists && !matchingEmailDocuments.some((document) => document.ref.path === ref.path)) {
          matchingEmailDocuments.push(existing);
        }
        const matchingEmailDocument = selectEmailVisitorDocument(matchingEmailDocuments);
        if (matchingEmailDocument) {
          return { user: matchingEmailDocument.data(), created: false };
        }
        const [visitorCounter, dailyUsers] = await Promise.all([
          transaction.get(counters.doc(`visitors-${dailyKey}`)),
          transaction.get(users.where('daily_key', '==', dailyKey))
        ]);
        const usedNumbers = [...dailyVisitorNumberMap(
          dailyUsers.docs.map((document) => document.data())
        ).values()];
        const counterValue = visitorCounter.exists ? Number(visitorCounter.data().nextId) - 1 : 0;
        const dailyNumber = Math.max(0, ...usedNumbers, counterValue) + 1;
        const id = await nextId(transaction, 'users');
        const now = timestamp();
        const user = {
          id,
          daily_number: dailyNumber,
          name,
          email,
          daily_key: dailyKey,
          email_daily_key: `${email}|${dailyKey}`,
          qr_token: token,
          qr_revoked: false,
          active: 1,
          current_ip: ip,
          current_area: area,
          time_in: null,
          time_out: null,
          last_seen_at: now,
          created_at: now
        };
        transaction.set(counters.doc(`visitors-${dailyKey}`), { nextId: dailyNumber + 1 });
        transaction.create(ref, user);
        return { user, created: true };
      });
      const user = Number.isSafeInteger(result.user.daily_number)
        ? result.user
        : await ensureDailyNumber(ref);
      if (ip) await this.updateVisitorLocation(user.id, dailyKey, ip);
      return { user, created: result.created };
    },
    async createGuestVisitor({ name, dailyKey, token }) {
      return firestore.runTransaction(async (transaction) => {
        const [visitorCounter, dailyUsers] = await Promise.all([
          transaction.get(counters.doc(`visitors-${dailyKey}`)),
          transaction.get(users.where('daily_key', '==', dailyKey))
        ]);
        const usedNumbers = [...dailyVisitorNumberMap(
          dailyUsers.docs.map((document) => document.data())
        ).values()];
        const counterValue = visitorCounter.exists ? Number(visitorCounter.data().nextId) - 1 : 0;
        const dailyNumber = Math.max(0, ...usedNumbers, counterValue) + 1;
        const id = await nextId(transaction, 'users');
        const now = timestamp();
        const user = {
          id,
          daily_number: dailyNumber,
          name,
          email: '',
          daily_key: dailyKey,
          email_daily_key: null,
          qr_token: token,
          qr_revoked: false,
          active: 1,
          current_ip: null,
          current_area: null,
          time_in: null,
          time_out: null,
          last_seen_at: now,
          created_at: now
        };
        transaction.set(counters.doc(`visitors-${dailyKey}`), { nextId: dailyNumber + 1 });
        transaction.create(users.doc(userDocumentId('', null, id)), user);
        return { user, created: true };
      });
    },
    async markAdminGeneratedPass(user) {
      const canonicalRef = users.doc(userDocumentId(user.email, user.daily_key, user.id));
      return firestore.runTransaction(async (transaction) => {
        const canonicalSnapshot = await transaction.get(canonicalRef);
        const documents = [];
        if (user.email) {
          const matchingEmailSnapshot = await transaction.get(
            users.where('email_daily_key', '==', `${user.email}|${user.daily_key}`)
          );
          documents.push(...matchingEmailSnapshot.docs);
        }
        if (canonicalSnapshot.exists
          && !documents.some((document) => document.ref.path === canonicalRef.path)) {
          documents.push(canonicalSnapshot);
        }
        const matchingDocument = documents.find(
          (document) => Number(document.data().id) === Number(user.id)
        );
        if (!matchingDocument) throw new Error('Generated visitor pass was not found for this day.');
        const existing = matchingDocument.data();
        if (user.email && existing.admin_generated === true) {
          const error = new Error('This email has already been used to generate a QR code today.');
          error.code = 'EMAIL_ALREADY_USED';
          throw error;
        }
        transaction.update(matchingDocument.ref, { admin_generated: true });
        return { ...existing, admin_generated: true };
      });
    },
    async listAdminGeneratedPasses(dailyKey) {
      const snapshot = await users.where('daily_key', '==', dailyKey).get();
      return snapshot.docs.map((document) => document.data())
        .filter((user) => user.admin_generated === true && user.qr_revoked !== true)
        .sort((left, right) => dailyVisitorId(left) - dailyVisitorId(right));
    },
    async hasAdminGeneratedEmailPass(email, dailyKey) {
      const snapshot = await users
        .where('email_daily_key', '==', `${email}|${dailyKey}`)
        .get();
      return snapshot.docs.some((document) => document.data().admin_generated === true);
    },
    async revokeAdminGeneratedPass(token, dailyKey) {
      return firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(
          users.where('qr_token', '==', token).limit(1)
        );
        const document = snapshot.docs.find((candidate) => (
          candidate.data().daily_key === dailyKey
          && candidate.data().admin_generated === true
        ));
        if (!document) return false;
        if (document.data().qr_revoked === true) return true;
        transaction.update(document.ref, { qr_revoked: true });
        return true;
      });
    },
    async getUserByToken(token) {
      const result = await users.where('qr_token', '==', token).limit(1).get();
      return result.empty ? null : ensureDailyNumber(result.docs[0].ref);
    },
    async getUserByEmailDay(email, dailyKey) {
      const ref = users.doc(userDocumentId(email, dailyKey));
      const snapshot = await ref.get();
      const matchingEmailSnapshot = await users
        .where('email_daily_key', '==', `${email}|${dailyKey}`)
        .get();
      const matchingEmailDocuments = [...matchingEmailSnapshot.docs];
      if (snapshot.exists && !matchingEmailDocuments.some((document) => document.ref.path === ref.path)) {
        matchingEmailDocuments.push(snapshot);
      }
      const matchingDocument = selectEmailVisitorDocument(matchingEmailDocuments);
      return matchingDocument ? ensureDailyNumber(matchingDocument.ref) : null;
    },
    async toggleVisit(token, dailyKey) {
      const user = await getUserByToken(token);
      if (!user) return { code: 'not_found' };
      if (user.daily_key !== dailyKey) return { code: 'expired' };
      if (user.qr_revoked === true) return { code: 'revoked' };
      const openKey = `${user.id}|${dailyKey}`;
      return firestore.runTransaction(async (transaction) => {
        const markerRef = openVisitMarkers.doc(openKey);
        const marker = await transaction.get(markerRef);
        let openVisit = null;
        if (marker.exists) {
          openVisit = await transaction.get(visits.doc(String(marker.data().visitId)));
        }
        if (openVisit && openVisit.exists && !openVisit.data().time_out) {
          transaction.update(openVisit.ref, { time_out: timestamp(), open_user_day_key: null });
          transaction.delete(markerRef);
          return { action: 'time_out', visitId: openVisit.data().id, name: user.name };
        }
        const id = await nextId(transaction, 'visits');
        const now = timestamp();
        const visitRef = visits.doc(String(id));
        transaction.create(visitRef, {
          id,
          user_id: user.id,
          daily_key: dailyKey,
          current_ip: user.current_ip || null,
          current_area: user.current_area || null,
          time_in: now,
          time_out: null,
          last_seen_at: now,
          legacy_user_id: null,
          open_user_day_key: openKey
        });
        const markerData = { visitId: id, userId: user.id, dailyKey };
        if (marker.exists) transaction.set(markerRef, markerData);
        else transaction.create(markerRef, markerData);
        return { action: 'time_in', visitId: id, name: user.name, status: 201 };
      });
    },
    async getAdminByEmail(email) {
      const snapshot = await admins.doc(email).get();
      return snapshot.exists ? snapshot.data() : null;
    },
    async listRouters() {
      const snapshot = await routers.get();
      return snapshot.docs.map((doc) => doc.data())
        .sort((left, right) => left.id - right.id)
        .map((router) => ({
          id: router.id,
          ipAddress: router.ip_address,
          areaName: router.area_name,
          pairingUrl: router.pairing_url || null,
          pairingUpdatedAt: router.pairing_updated_at || null,
          refreshRequestId: router.refresh_request_id || null
        }));
    },
    async requestRouterRefresh(ipAddress) {
      const ref = routers.doc(ipAddress);
      const router = await ref.get();
      if (!router.exists) {
        const error = new Error('The refresh request refers to an unconfigured router.');
        error.code = 'ROUTER_NOT_CONFIGURED';
        throw error;
      }
      const requestId = crypto.randomUUID();
      await ref.update({ refresh_request_id: requestId });
      return requestId;
    },
    async updateRouterPairingUrl(ipAddress, pairingUrl) {
      const ref = routers.doc(ipAddress);
      const router = await ref.get();
      if (!router.exists) {
        const error = new Error('The pairing URL refers to an unconfigured router.');
        error.code = 'ROUTER_NOT_CONFIGURED';
        throw error;
      }
      await ref.update({ pairing_url: pairingUrl, pairing_updated_at: timestamp() });
    },
    async addRouter(ipAddress, areaName) {
      const ref = routers.doc(ipAddress);
      return firestore.runTransaction(async (transaction) => {
        const existing = await transaction.get(ref);
        if (existing.exists) {
          const error = new Error('That router IP is already configured.');
          error.code = 'ROUTER_EXISTS';
          throw error;
        }
        const id = await nextId(transaction, 'routers');
        const router = { id, ip_address: ipAddress, area_name: areaName, created_at: timestamp() };
        transaction.create(ref, router);
        return { id, ipAddress, areaName };
      });
    },
    async deleteRouter(id) {
      const result = await routers.where('id', '==', Number(id)).limit(1).get();
      if (!result.empty) {
        await Promise.all([
          result.docs[0].ref.delete(),
          routerSnapshots.doc(result.docs[0].id).delete()
        ]);
      }
    },
    async saveRouterSnapshot(routerIp, devices, dailyKey) {
      const routerRef = routers.doc(routerIp);
      const routerSnapshot = await routerRef.get();
      if (!routerSnapshot.exists) {
        const error = new Error('The collector submitted an unconfigured router IP.');
        error.code = 'ROUTER_NOT_CONFIGURED';
        throw error;
      }
      const areaName = routerSnapshot.data().area_name;
      const observedAt = new Date().toISOString();
      await routerSnapshots.doc(routerIp).set({
        router_ip: routerIp,
        area_name: areaName,
        observed_at: observedAt,
        devices
      });
      for (const device of devices) {
        const bindingSnapshot = await deviceBindings.doc(device.deviceId).get();
        if (bindingSnapshot.exists) {
          await updateBoundVisitorLocation(bindingSnapshot.data().email, dailyKey, device.ipAddress, areaName);
        }
      }
      return { routerIp, areaName, observedAt, deviceCount: devices.length };
    },
    async listRouterSnapshots() {
      const snapshots = await routerSnapshots.get();
      return snapshots.docs.flatMap((snapshot) => {
        const data = snapshot.data();
        return data.devices.map((device) => ({
          ...device,
          routerIp: data.router_ip,
          areaName: data.area_name,
          observedAt: data.observed_at
        }));
      });
    },
    async listRouterSnapshotStatuses() {
      const [routerSnapshot, snapshotCollection] = await Promise.all([
        routers.get(),
        routerSnapshots.get()
      ]);
      const observedAtByRouter = new Map(snapshotCollection.docs.map((snapshot) => [
        snapshot.id,
        snapshot.data().observed_at || null
      ]));
      return routerSnapshot.docs.map((router) => ({
        ipAddress: router.data().ip_address,
        observedAt: observedAtByRouter.get(router.id) || null
      })).sort((left, right) => left.ipAddress.localeCompare(right.ipAddress));
    },
    async listDeviceBindings() {
      const snapshot = await deviceBindings.get();
      return snapshot.docs.map((document) => ({
        deviceId: document.id,
        email: document.data().email,
        deviceSuffix: document.data().device_suffix,
        deviceName: document.data().device_name,
        createdAt: document.data().created_at
      }));
    },
    async listDeviceBindingIdsForVisitor(email) {
      const snapshot = await deviceBindings.where('email', '==', email).get();
      return snapshot.docs.map((document) => document.id);
    },
    async getVisitorSessionClientId(email, dailyKey) {
      const snapshot = await visitorSessionLocks.doc(visitorSessionDocumentId(email, dailyKey)).get();
      return snapshot.exists ? snapshot.data().client_id : null;
    },
    async claimVisitorSession(email, dailyKey, clientId) {
      const lockRef = visitorSessionLocks.doc(visitorSessionDocumentId(email, dailyKey));
      await firestore.runTransaction(async (transaction) => {
        const lockSnapshot = await transaction.get(lockRef);
        if (lockSnapshot.exists && lockSnapshot.data().client_id !== clientId) {
          throw visitorSessionConflict();
        }
        if (!lockSnapshot.exists) {
          transaction.set(lockRef, {
            email,
            daily_key: dailyKey,
            client_id: clientId,
            updated_at: timestamp()
          });
        }
      });
    },
    async bindDeviceToVisitor(deviceId, email, dailyKey, routerIp, clientId) {
      const snapshots = routerIp
        ? [await routerSnapshots.doc(routerIp).get()]
        : (await routerSnapshots.get()).docs;
      let device = null;
      let areaName = null;
      for (const snapshot of snapshots) {
        if (!snapshot.exists) continue;
        const data = snapshot.data();
        if (timestampMilliseconds(data.observed_at) < Date.now() - 60000) continue;
        device = data.devices.find((entry) => entry.deviceId === deviceId);
        if (device) {
          areaName = data.area_name;
          break;
        }
      }
      if (!device) {
        const error = new Error('That device is not currently connected to a configured router.');
        error.code = 'DEVICE_NOT_ONLINE';
        throw error;
      }
      const lockRef = visitorSessionLocks.doc(visitorSessionDocumentId(email, dailyKey));
      const bindingRef = deviceBindings.doc(deviceId);
      const binding = await firestore.runTransaction(async (transaction) => {
        const [lockSnapshot, existingBinding] = await Promise.all([
          transaction.get(lockRef),
          transaction.get(bindingRef)
        ]);
        if (!lockSnapshot.exists || lockSnapshot.data().client_id !== clientId) {
          throw visitorSessionConflict();
        }
        const deviceBinding = {
          email,
          device_suffix: device.deviceSuffix,
          device_name: device.deviceName,
          created_at: existingBinding.exists ? existingBinding.data().created_at : timestamp()
        };
        transaction.set(bindingRef, deviceBinding);
        return {
          deviceId,
          email,
          areaName,
          deviceSuffix: device.deviceSuffix,
          deviceName: device.deviceName
        };
      });
      await updateBoundVisitorLocation(email, dailyKey, device.ipAddress, areaName);
      return binding;
    },
    async deleteDeviceBinding(deviceId) {
      const ref = deviceBindings.doc(deviceId);
      const snapshot = await ref.get();
      if (!snapshot.exists) return false;
      await ref.delete();
      return true;
    },
    async listActiveUsers(dailyKey, routerDevices, routerSnapshotsFresh = false) {
      const snapshot = await visits.where('daily_key', '==', dailyKey).get();
      const open = snapshot.docs.map((doc) => doc.data()).filter((visit) => !visit.time_out);
      const usersById = new Map();
      await Promise.all(open.map(async (visit) => {
        if (usersById.has(visit.user_id)) return;
        const user = await getUserById(visit.user_id);
        if (user) usersById.set(visit.user_id, await ensureDailyNumber(user.ref));
      }));
      const threshold = Date.now() - 60000;
      const bindingSnapshot = await deviceBindings.get();
      const emailByDevice = new Map(bindingSnapshot.docs.map((binding) => [
        binding.id,
        binding.data().email
      ]));
      const visitorEmailsWithDevices = new Set(emailByDevice.values());
      const latestLocations = new Map();
      const devices = routerDevices || (await routerSnapshots.get()).docs.flatMap((snapshot) => {
        const data = snapshot.data();
        return data.devices.map((device) => ({
          ...device,
          areaName: data.area_name,
          observedAt: data.observed_at
        }));
      });
      devices.forEach((device) => {
        const email = emailByDevice.get(device.deviceId);
        if (!email) return;
        const observedAt = timestampMilliseconds(device.observedAt);
        const current = latestLocations.get(email);
        if (!current || observedAt >= current.observedAt) {
          latestLocations.set(email, {
            areaName: device.areaName,
            ipAddress: device.ipAddress,
            observedAt
          });
        }
      });
      return open.filter((visit) => usersById.has(visit.user_id)).map((visit) => {
        const user = usersById.get(visit.user_id);
        const location = latestLocations.get(user.email);
        const lastSeen = location ? location.observedAt : timestampMilliseconds(visit.last_seen_at);
        const currentIp = location?.ipAddress || visit.current_ip;
        const noPhoneInUse = !user.email;
        const deviceMissingFromFreshSnapshots = routerSnapshotsFresh
          && visitorEmailsWithDevices.has(user.email)
          && !location;
        return {
          id: dailyVisitorId(user),
          name: user.name,
          email: user.email,
          currentArea: noPhoneInUse
            ? 'No phone use'
            : !currentIp
            ? 'Waiting for phone pairing'
            : deviceMissingFromFreshSnapshots || !Number.isFinite(lastSeen) || lastSeen < threshold
              ? 'Disconnected'
              : location?.areaName || visit.current_area,
          currentIp: noPhoneInUse ? 'No phone use' : currentIp,
          timeIn: visit.time_in,
          timeOut: visit.time_out
        };
      }).sort((left, right) => left.id - right.id);
    },
    async listRecords(today, date) {
      const [visitSnapshot, userSnapshot] = await Promise.all([visits.get(), users.get()]);
      const usersById = new Map(userSnapshot.docs.map((doc) => [doc.data().id, doc.data()]));
      const dailyNumbers = dailyVisitorNumberMap(userSnapshot.docs.map((doc) => doc.data()));
      return visitSnapshot.docs.map((doc) => doc.data())
        .filter((visit) => (visit.time_out || visit.daily_key < today) && (date === 'all' || visit.daily_key === date))
        .sort((left, right) => right.id - left.id)
        .filter((visit) => usersById.has(visit.user_id))
        .map((visit) => ({
          id: dailyNumbers.get(visit.user_id),
          date: visit.daily_key,
          visitId: visit.id,
          name: usersById.get(visit.user_id).name,
          email: usersById.get(visit.user_id).email,
          currentArea: visit.current_area,
          currentIp: visit.current_ip,
          timeIn: visit.time_in,
          timeOut: visit.time_out
        }));
    },
    async deleteVisit(id) {
      const ref = visits.doc(String(id));
      return firestore.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists) return false;
        const visit = snapshot.data();
        const markerRef = visit.open_user_day_key
          ? openVisitMarkers.doc(visit.open_user_day_key)
          : null;
        const marker = markerRef ? await transaction.get(markerRef) : null;
        if (marker && marker.exists && marker.data().visitId === id) transaction.delete(markerRef);
        transaction.delete(ref);
        return true;
      });
    }
  };
}

async function createStore({ adminEmail, adminPassword }) {
  const hasFirebaseCredentials = Boolean(
    process.env.FIREBASE_SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS
  );
  if (process.env.VERCEL && !hasFirebaseCredentials) {
    throw new Error(
      'Persistent storage is not configured for Vercel. Set FIREBASE_PROJECT_ID and FIREBASE_SERVICE_ACCOUNT before deploying.'
    );
  }
  if (process.env.VERCEL || hasFirebaseCredentials) {
    const store = await createFirestoreStore();
    await store.initializeAdmin(adminEmail, adminPassword);
    return store;
  }
  const store = createSqliteStore(initializeSqlite());
  await store.initializeAdmin(adminEmail, adminPassword);
  return store;
}

module.exports = {
  createStore,
  createFirestoreStore,
  createSqliteStore,
  initializeSqlite,
  userDocumentId,
  dailyVisitorId,
  selectEmailVisitorDocument
};
