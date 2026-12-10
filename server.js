const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const { createStore } = require('./store');

const app = express();
const port = Number(process.env.PORT || 3000);
const appTimeZone = process.env.APP_TIME_ZONE || 'Asia/Manila';
const dayFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: appTimeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});
const dateTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: appTimeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});
const adminEmail = String(process.env.ADMIN_EMAIL || 'arlrelandm@gmail.com').trim().toLowerCase();
const adminPassword = process.env.ADMIN_PASSWORD;
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const collectorSecret = process.env.ROUTER_COLLECTOR_SECRET || '';
const collectorTrackingEnabled = Boolean(collectorSecret);
if (collectorSecret && Buffer.byteLength(collectorSecret) < 32) {
  throw new Error('ROUTER_COLLECTOR_SECRET must contain at least 32 bytes.');
}
if (process.env.VERCEL && !process.env.SESSION_SECRET) {
  console.warn('SESSION_SECRET is not set; admin sessions may not survive Vercel instance changes.');
}
if (process.env.VERCEL || process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
const storePromise = createStore({ adminEmail, adminPassword });
storePromise.catch((error) => console.error('Failed to initialize the data store.', error));

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieSession({
  name: 'qr-area-session',
  keys: [sessionSecret],
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production'
}));
app.get('/vendor/html5-qrcode.min.js', (request, response) => {
  response.sendFile(path.join(__dirname, 'node_modules', 'html5-qrcode', 'html5-qrcode.min.js'));
});
app.use(express.static(path.join(__dirname, 'public')));

function getClientIp(request) {
  if ((process.env.VERCEL || process.env.TRUST_PROXY === '1') && request.headers['x-forwarded-for']) {
    return request.headers['x-forwarded-for'].split(',')[0].trim();
  }
  return (request.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function validIpv4(value) {
  const parts = String(value).trim().split('.');
  return parts.length === 4 && parts.every((part) => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function validPrivateIpv4(value) {
  if (!validIpv4(value)) return false;
  const [first, second] = value.split('.').map(Number);
  return first === 10
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168);
}

function validEmailAddress(value) {
  if (value.length > 254) return false;
  const [localPart, domain, ...extraParts] = value.split('@');
  if (!localPart || localPart.length > 64 || !domain || extraParts.length) return false;
  if (localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) return false;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(localPart)) return false;
  const labels = domain.split('.');
  return domain.toLowerCase() === 'gmail.com'
    && labels.length > 1
    && labels[labels.length - 1].length >= 2
    && labels.every((label) => (
      label.length > 0
      && label.length <= 63
      && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
    ));
}

function validPairingUrl(value) {
  if (value === null) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'http:'
      && validPrivateIpv4(url.hostname)
      && Boolean(url.port)
      && url.pathname === '/'
      && !url.search
      && !url.hash
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

function timestampMilliseconds(value) {
  if (!value) return NaN;
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(normalized);
}

function requireAdmin(request, response, next) {
  if (!request.session.adminId) return response.status(401).json({ error: 'Admin login required.' });
  next();
}

function requireCollector(request, response, next) {
  if (!collectorSecret) return response.status(503).json({ error: 'Router collector is not configured.' });
  const authorization = request.get('authorization') || '';
  const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const expectedBuffer = Buffer.from(collectorSecret);
  const suppliedBuffer = Buffer.from(supplied);
  if (suppliedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) {
    return response.status(401).json({ error: 'Invalid collector authorization.' });
  }
  next();
}

function asyncRoute(handler) {
  return (request, response, next) => handler(request, response).catch(next);
}

async function claimVisitorSession(response, store, email, dailyKey, clientId) {
  try {
    await store.claimVisitorSession(email, dailyKey, clientId);
    return true;
  } catch (error) {
    if (error.code === 'VISITOR_SESSION_ACTIVE') {
      response.status(409).json({ error: error.message, code: error.code });
      return false;
    }
    throw error;
  }
}

function localDateParts(date, formatter = dayFormatter) {
  return Object.fromEntries(formatter.formatToParts(date)
    .filter((part) => part.type !== 'literal')
    .map((part) => [part.type, Number(part.value)]));
}

function currentDayKey(date = new Date()) {
  const { year, month, day } = localDateParts(date);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function nextLocalMidnight() {
  const today = localDateParts(new Date());
  const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  const target = Date.UTC(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth(), tomorrow.getUTCDate());
  let timestamp = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const local = localDateParts(new Date(timestamp), dateTimeFormatter);
    const representedAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    const adjustment = target - representedAsUtc;
    timestamp += adjustment;
    if (adjustment === 0) break;
  }
  return new Date(timestamp);
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;'
  })[character]);
}

function qrNameLines(value) {
  const words = String(value).trim().split(/\s+/);
  const lines = [];
  let line = '';
  words.forEach((word) => {
    while (word.length > 30) {
      if (line) {
        lines.push(line);
        line = '';
      }
      lines.push(word.slice(0, 30));
      word = word.slice(30);
    }
    if (line && `${line} ${word}`.length > 30) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  });
  if (line) lines.push(line);
  return lines.slice(0, 4);
}

async function qrPassSvg(user) {
  const qrSvg = await QRCode.toString(user.qr_token, {
    type: 'svg',
    width: 320,
    margin: 2,
    color: { dark: '#07111f', light: '#ffffff' }
  });
  const svgMatch = qrSvg.match(/^<svg\b[^>]*viewBox="([^"]+)"[^>]*>([\s\S]*)<\/svg>/);
  if (!svgMatch) throw new Error('Could not generate the downloadable QR code.');
  const name = qrNameLines(user.name)
    .map((line, index) => `<text x="240" y="${563 + index * 27}" text-anchor="middle" font-family="Arial, sans-serif" font-size="21" font-weight="700" fill="#10233b">${escapeXml(line)}</text>`)
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="700" viewBox="0 0 480 700">
  <rect x="1" y="1" width="478" height="698" rx="28" fill="#ffffff" stroke="#dce6f0" stroke-width="2"/>
  <text x="240" y="55" text-anchor="middle" font-family="Arial, sans-serif" font-size="28" font-weight="700" fill="#10233b">GatePass</text>
  <text x="240" y="83" text-anchor="middle" font-family="Arial, sans-serif" font-size="15" letter-spacing="2" fill="#56708c">DAILY VISITOR PASS</text>
  <text x="240" y="123" text-anchor="middle" font-family="Arial, sans-serif" font-size="17" font-weight="700" fill="#10233b">DATE: ${escapeXml(user.daily_key)}</text>
  <text x="240" y="150" text-anchor="middle" font-family="Arial, sans-serif" font-size="17" font-weight="700" fill="#10233b">VISITOR ID: ${escapeXml(user.daily_number ?? user.id)}</text>
  <svg x="80" y="168" width="320" height="320" viewBox="${svgMatch[1]}" shape-rendering="crispEdges">${svgMatch[2]}</svg>
  <text x="240" y="535" text-anchor="middle" font-family="Arial, sans-serif" font-size="13" letter-spacing="2" fill="#56708c">VISITOR NAME</text>
  ${name}
  <text x="240" y="680" text-anchor="middle" font-family="Arial, sans-serif" font-size="12" letter-spacing="1" fill="#56708c">VALID FOR THIS DATE ONLY</text>
</svg>`;
}

async function qrResponse(user) {
  const id = user.daily_number ?? user.id;
  const qrImageData = await QRCode.toDataURL(user.qr_token, { width: 240, margin: 2 });
  return {
    id,
    name: user.name,
    date: user.daily_key,
    token: user.qr_token,
    qrImageData,
    expiresAt: nextLocalMidnight().toISOString()
  };
}

function rejectRevokedQr(response, user) {
  if (!user.qr_revoked) return false;
  response.status(410).json({ error: 'This QR code was deleted and can no longer be used.' });
  return true;
}

app.post('/api/register', asyncRoute(async (request, response) => {
  const name = String(request.body.name || '').trim();
  const email = String(request.body.email || '').trim().toLowerCase();
  const clientId = String(request.body.clientId || '');
  if (!name || name.length > 100) return response.status(400).json({ error: 'Enter a name between 1 and 100 characters.' });
  if (!validEmailAddress(email)) {
    return response.status(400).json({ error: 'Enter a valid @gmail.com address.' });
  }
  if (!/^[a-f0-9]{64}$/.test(clientId)) {
    return response.status(400).json({ error: 'Could not identify this browser session. Enable site storage and retry.' });
  }
  const dailyKey = currentDayKey();
  const ip = collectorTrackingEnabled ? null : getClientIp(request);
  const store = await storePromise;
  if (!await claimVisitorSession(response, store, email, dailyKey, clientId)) return;
  const { user, created } = await store.createOrGetVisitor({
    name,
    email,
    dailyKey,
    token: crypto.randomBytes(24).toString('base64url'),
    ip
  });
  if (rejectRevokedQr(response, user)) return;
  response.status(created ? 201 : 200).json(await qrResponse(user));
}));

app.get('/api/qr/:token.png', asyncRoute(async (request, response) => {
  const store = await storePromise;
  const user = await store.getUserByToken(request.params.token);
  if (!user) return response.status(404).json({ error: 'QR code not found.' });
  if (rejectRevokedQr(response, user)) return;
  if (user.daily_key !== currentDayKey()) {
    return response.status(410).json({ error: 'This QR code expired at midnight.' });
  }
  let image;
  try {
    image = await QRCode.toBuffer(user.qr_token, { width: 240, margin: 2 });
  } catch (error) {
    console.error('Could not generate QR code image.', error);
    return response.status(500).json({ error: 'Could not generate the QR code image. Please try again.' });
  }
  if (request.query.download === '1') {
    const safeName = user.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'visitor';
    response.attachment(`gatepass-${user.daily_key}-id-${user.daily_number ?? user.id}-${safeName}.png`);
  }
  response.type('png').send(image);
}));

app.get('/api/qr/:token.svg', asyncRoute(async (request, response) => {
  const store = await storePromise;
  const user = await store.getUserByToken(request.params.token);
  if (!user) return response.status(404).json({ error: 'QR code not found.' });
  if (rejectRevokedQr(response, user)) return;
  if (user.daily_key !== currentDayKey()) {
    return response.status(410).json({ error: 'This QR code expired at midnight.' });
  }
  const svg = await qrPassSvg(user);
  if (request.query.download === '1') {
    const safeName = user.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'visitor';
    response.attachment(`gatepass-${user.daily_key}-id-${user.daily_number ?? user.id}-${safeName}.svg`);
  }
  response.type('image/svg+xml').send(svg);
}));

app.post('/api/admin/scan', requireAdmin, asyncRoute(async (request, response) => {
  const token = String(request.body.token || '');
  const store = await storePromise;
  const result = await store.toggleVisit(token, currentDayKey());
  if (result.code === 'not_found') return response.status(404).json({ error: 'QR code not found.' });
  if (result.code === 'expired') return response.status(410).json({ error: 'This QR code expired at midnight.' });
  if (result.code === 'revoked') return response.status(410).json({ error: 'This QR code was deleted and can no longer be used.' });
  response.status(result.action === 'time_in' ? 201 : 200).json(result);
}));

app.get('/api/admin/visitors/qr', requireAdmin, asyncRoute(async (request, response) => {
  const dailyKey = currentDayKey();
  const store = await storePromise;
  const passes = await store.listAdminGeneratedPasses(dailyKey);
  response.set('Cache-Control', 'no-store').json({
    date: dailyKey,
    expiresAt: nextLocalMidnight().toISOString(),
    passes: passes.map((user) => {
      const token = encodeURIComponent(user.qr_token);
      return {
        id: user.daily_number ?? user.id,
        name: user.name,
        email: user.email,
        date: user.daily_key,
        token: user.qr_token,
        qrImageUrl: `/api/qr/${token}.png`,
        qrDownloadUrl: `/api/qr/${token}.png?download=1`
      };
    })
  });
}));

app.post('/api/admin/visitors/qr', requireAdmin, asyncRoute(async (request, response) => {
  const name = String(request.body.name || '').trim();
  const email = String(request.body.email || '').trim().toLowerCase();
  if (!name || name.length > 100) {
    return response.status(400).json({ error: 'Enter a name between 1 and 100 characters.' });
  }
  if (email && !validEmailAddress(email)) {
    return response.status(400).json({ error: 'Enter a valid @gmail.com address or leave it blank.' });
  }
  const store = await storePromise;
  const dailyKey = currentDayKey();
  if (email && await store.hasAdminGeneratedEmailPass(email, dailyKey)) {
    return response.status(409).json({ error: 'This email has already been used to generate a QR code today.' });
  }
  const result = email
    ? await store.createOrGetVisitor({
      name,
      email,
      dailyKey,
      token: crypto.randomBytes(24).toString('base64url'),
      ip: null
    })
    : await store.createGuestVisitor({
      name,
      dailyKey,
      token: crypto.randomBytes(24).toString('base64url')
    });
  try {
    const user = await store.markAdminGeneratedPass(result.user);
    response.status(result.created ? 201 : 200).json(await qrResponse(user));
  } catch (error) {
    if (error.code === 'EMAIL_ALREADY_USED') {
      return response.status(409).json({ error: error.message });
    }
    throw error;
  }
}));

app.delete('/api/admin/visitors/qr/:token', requireAdmin, asyncRoute(async (request, response) => {
  const token = String(request.params.token || '');
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) {
    return response.status(400).json({ error: 'Provide a valid generated QR code.' });
  }
  const store = await storePromise;
  const deleted = await store.revokeAdminGeneratedPass(token, currentDayKey());
  if (!deleted) return response.status(404).json({ error: 'Generated QR code not found for today.' });
  response.status(204).end();
}));

app.get('/api/admin/me', (request, response) => response.json({ authenticated: Boolean(request.session.adminId) }));

app.post('/api/access', asyncRoute(async (request, response) => {
  const email = String(request.body.email || '').trim().toLowerCase();
  const clientId = String(request.body.clientId || '');
  if (!validEmailAddress(email)) {
    return response.status(400).json({ error: 'Enter a valid @gmail.com address.' });
  }
  if (email === adminEmail) return response.json({ requiresPassword: true });
  if (!/^[a-f0-9]{64}$/.test(clientId)) {
    return response.status(400).json({ error: 'Could not identify this browser session. Enable site storage and retry.' });
  }

  const store = await storePromise;
  const dailyKey = currentDayKey();
  if (!await claimVisitorSession(response, store, email, dailyKey, clientId)) return;
  const user = await store.getUserByEmailDay(email, dailyKey);
  if (!user) return response.json({ requiresPassword: false });
  if (rejectRevokedQr(response, user)) return;
  if (!collectorTrackingEnabled) {
    await store.updateVisitorLocation(user.id, user.daily_key, getClientIp(request));
  }
  response.json({ requiresPassword: false, registration: await qrResponse(user) });
}));

app.post('/api/visitor/heartbeat', asyncRoute(async (request, response) => {
  const token = String(request.body.token || '');
  const clientId = String(request.body.clientId || '');
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) {
    return response.status(400).json({ error: 'Provide a valid visitor QR token.' });
  }
  if (!/^[a-f0-9]{64}$/.test(clientId)) {
    return response.status(400).json({ error: 'Could not identify this browser session. Enable site storage and retry.' });
  }
  const store = await storePromise;
  const user = await store.getUserByToken(token);
  if (!user) return response.status(404).json({ error: 'Visitor QR code not found.' });
  if (rejectRevokedQr(response, user)) return;
  if (user.daily_key !== currentDayKey()) {
    return response.status(410).json({ error: 'Visitor QR code expired.' });
  }
  if (!await claimVisitorSession(response, store, user.email, user.daily_key, clientId)) return;
  const area = collectorTrackingEnabled
    ? user.current_area || 'Unmapped'
    : await store.updateVisitorLocation(user.id, user.daily_key, getClientIp(request));
  response.json({ ok: true, area });
}));

app.post('/api/admin/login', asyncRoute(async (request, response) => {
  const email = String(request.body.email || '').trim().toLowerCase();
  const password = String(request.body.password || '');
  const store = await storePromise;
  const admin = email === adminEmail ? await store.getAdminByEmail(adminEmail) : null;
  if (!admin || !bcrypt.compareSync(password, admin.password_hash)) {
    return response.status(401).json({ error: 'Invalid email or password.' });
  }
  request.session.adminId = admin.id;
  response.json({ ok: true });
}));

app.post('/api/admin/logout', requireAdmin, (request, response) => {
  request.session = null;
  response.json({ ok: true });
});

app.get('/api/admin/routers', requireAdmin, asyncRoute(async (request, response) => {
  const store = await storePromise;
  response.json(await store.listRouters());
}));

app.post('/api/admin/routers', requireAdmin, asyncRoute(async (request, response) => {
  const ipAddress = String(request.body.ipAddress || '').trim();
  const areaName = String(request.body.areaName || '').trim();
  if (!validIpv4(ipAddress) || !areaName || areaName.length > 100) {
    return response.status(400).json({ error: 'Provide a valid IPv4 address and area name.' });
  }
  try {
    const store = await storePromise;
    const router = await store.addRouter(ipAddress, areaName);
    response.status(201).json(router);
  } catch (error) {
    if (error.code === 'ROUTER_EXISTS' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return response.status(409).json({ error: 'That router IP is already configured.' });
    }
    throw error;
  }
}));

app.delete('/api/admin/routers/:id', requireAdmin, asyncRoute(async (request, response) => {
  const store = await storePromise;
  await store.deleteRouter(Number(request.params.id));
  response.status(204).end();
}));

app.post('/api/admin/collector/refresh', requireAdmin, asyncRoute(async (request, response) => {
  if (!collectorTrackingEnabled) {
    return response.status(503).json({ error: 'Router collector is not configured.' });
  }
  const routerIp = String(request.body.routerIp || '').trim();
  if (!validIpv4(routerIp)) {
    return response.status(400).json({ error: 'Provide a valid router IPv4 address.' });
  }
  try {
    const store = await storePromise;
    const requestId = await store.requestRouterRefresh(routerIp);
    response.status(202).json({ ok: true, requestId });
  } catch (error) {
    if (error.code === 'ROUTER_NOT_CONFIGURED') {
      return response.status(400).json({ error: error.message });
    }
    throw error;
  }
}));

app.get('/api/collector/config', requireCollector, asyncRoute(async (request, response) => {
  const store = await storePromise;
  response.json({ routers: await store.listRouters() });
}));

app.post('/api/collector/snapshot', requireCollector, asyncRoute(async (request, response) => {
  const routerIp = String(request.body.routerIp || '').trim();
  const devices = request.body.devices;
  if (!validIpv4(routerIp) || !Array.isArray(devices) || devices.length > 200) {
    return response.status(400).json({ error: 'Provide a router IPv4 address and no more than 200 connected devices.' });
  }
  const validDevices = [];
  const seenDeviceIds = new Set();
  for (const device of devices) {
    if (!device || !/^[a-f0-9]{64}$/.test(device.deviceId || '')
      || !validIpv4(device.ipAddress)
      || typeof device.deviceName !== 'string'
      || device.deviceName.length > 100
      || !/^[a-f0-9]{4}$/.test(device.deviceSuffix || '')
      || !['Wired', 'Wireless', 'Unknown'].includes(device.connectionType)) {
      return response.status(400).json({ error: 'A connected device has invalid or unsupported fields.' });
    }
    if (seenDeviceIds.has(device.deviceId)) {
      return response.status(400).json({ error: 'A connected device was included more than once.' });
    }
    seenDeviceIds.add(device.deviceId);
    validDevices.push({
      deviceId: device.deviceId,
      deviceSuffix: device.deviceSuffix,
      deviceName: device.deviceName,
      ipAddress: device.ipAddress,
      connectionType: device.connectionType
    });
  }
  try {
    const store = await storePromise;
    response.json(await store.saveRouterSnapshot(routerIp, validDevices, currentDayKey()));
  } catch (error) {
    if (error.code === 'ROUTER_NOT_CONFIGURED') {
      return response.status(400).json({ error: error.message });
    }
    throw error;
  }
}));

app.post('/api/collector/pairing-urls', requireCollector, asyncRoute(async (request, response) => {
  const routers = request.body.routers;
  if (!Array.isArray(routers) || routers.length > 50 || routers.some((entry) => (
    !entry
    || !validIpv4(entry.routerIp)
    || !validPairingUrl(entry.pairingUrl)
  ))) {
    return response.status(400).json({ error: 'Provide pairing URLs for configured routers.' });
  }

  const store = await storePromise;
  try {
    for (const router of routers) {
      await store.updateRouterPairingUrl(router.routerIp, router.pairingUrl);
    }
  } catch (error) {
    if (error.code === 'ROUTER_NOT_CONFIGURED') {
      return response.status(400).json({ error: error.message });
    }
    throw error;
  }
  response.json({ ok: true });
}));

app.post('/api/visitor/pairing-links', asyncRoute(async (request, response) => {
  const token = String(request.body.token || '');
  const clientId = String(request.body.clientId || '');
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) {
    return response.status(400).json({ error: 'Provide a valid visitor QR code.' });
  }
  if (!/^[a-f0-9]{64}$/.test(clientId)) {
    return response.status(400).json({ error: 'Could not identify this browser session. Enable site storage and retry.' });
  }
  const store = await storePromise;
  const user = await store.getUserByToken(token);
  if (!user) return response.status(404).json({ error: 'Visitor QR code not found.' });
  if (rejectRevokedQr(response, user)) return;
  if (user.daily_key !== currentDayKey()) {
    return response.status(410).json({ error: 'Visitor QR code expired.' });
  }
  if (!await claimVisitorSession(response, store, user.email, user.daily_key, clientId)) return;
  const routers = await store.listRouters();
  const pairedDeviceIds = collectorTrackingEnabled
    ? await store.listDeviceBindingIdsForVisitor(user.email)
    : [];
  const activeClientId = await store.getVisitorSessionClientId(user.email, user.daily_key);
  response.json({
    enabled: collectorTrackingEnabled,
    areas: routers.map((router) => router.areaName),
    pairedDeviceIds,
    sessionClaimedToday: Boolean(activeClientId),
    links: (collectorTrackingEnabled ? routers : []).filter((router) => router.pairingUrl
      && Number.isFinite(timestampMilliseconds(router.pairingUpdatedAt))
      && Date.now() - timestampMilliseconds(router.pairingUpdatedAt) <= 60000).map((router) => ({
      routerIp: router.ipAddress,
      areaName: router.areaName,
      pairingUrl: router.pairingUrl
    }))
  });
}));

app.post('/api/visitor/pair', asyncRoute(async (request, response) => {
  const token = String(request.body.token || '');
  const clientId = String(request.body.clientId || '');
  const deviceId = String(request.body.deviceId || '');
  const routerIp = String(request.body.routerIp || '');
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)
    || !/^[a-f0-9]{64}$/.test(clientId)
    || !/^[a-f0-9]{64}$/.test(deviceId)
    || !validIpv4(routerIp)) {
    return response.status(400).json({ error: 'Provide a valid QR code and detected router device.' });
  }

  const store = await storePromise;
  const user = await store.getUserByToken(token);
  if (!user) return response.status(404).json({ error: 'Visitor QR code not found.' });
  if (rejectRevokedQr(response, user)) return;
  if (user.daily_key !== currentDayKey()) {
    return response.status(410).json({ error: 'Visitor QR code expired.' });
  }
  if (!await claimVisitorSession(response, store, user.email, user.daily_key, clientId)) return;
  try {
    const binding = await store.bindDeviceToVisitor(
      deviceId,
      user.email,
      user.daily_key,
      routerIp,
      clientId
    );
    response.json({
      ok: true,
      deviceId: binding.deviceId,
      areaName: binding.areaName,
      deviceSuffix: binding.deviceSuffix
    });
  } catch (error) {
    if (error.code === 'VISITOR_SESSION_ACTIVE') {
      return response.status(409).json({ error: error.message, code: error.code });
    }
    if (error.code === 'DEVICE_NOT_ONLINE') {
      return response.status(409).json({ error: 'This phone is not currently connected to the selected router.' });
    }
    if (error.code === 'ROUTER_NOT_CONFIGURED') {
      return response.status(400).json({ error: 'The selected router is not configured.' });
    }
    throw error;
  }
}));

app.post('/api/collector/pair', requireCollector, asyncRoute(async (request, response) => {
  const token = String(request.body.token || '');
  const deviceId = String(request.body.deviceId || '');
  const routerIp = String(request.body.routerIp || '');
  const clientId = String(request.body.clientId || '');
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)
    || !/^[a-f0-9]{64}$/.test(deviceId)
    || !/^[a-f0-9]{64}$/.test(clientId)
    || !validIpv4(routerIp)) {
    return response.status(400).json({ error: 'Provide a valid QR code and detected router device.' });
  }

  const store = await storePromise;
  const user = await store.getUserByToken(token);
  if (!user) return response.status(404).json({ error: 'Visitor QR code not found.' });
  if (rejectRevokedQr(response, user)) return;
  if (user.daily_key !== currentDayKey()) {
    return response.status(410).json({ error: 'Visitor QR code expired.' });
  }
  if (!await claimVisitorSession(response, store, user.email, user.daily_key, clientId)) return;
  try {
    const binding = await store.bindDeviceToVisitor(
      deviceId,
      user.email,
      user.daily_key,
      routerIp,
      clientId
    );
    response.json({ ok: true, deviceSuffix: binding.deviceSuffix });
  } catch (error) {
    if (error.code === 'VISITOR_SESSION_ACTIVE') {
      return response.status(409).json({ error: error.message, code: error.code });
    }
    if (error.code === 'DEVICE_NOT_ONLINE') {
      return response.status(409).json({ error: 'This phone is not currently connected to the selected router.' });
    }
    if (error.code === 'ROUTER_NOT_CONFIGURED') {
      return response.status(400).json({ error: 'The selected router is not configured.' });
    }
    throw error;
  }
}));

async function getCollectorDevicesPayload(store) {
  const [devices, routers, routerSnapshotStatuses] = await Promise.all([
    store.listRouterSnapshots(),
    store.listRouters(),
    store.listRouterSnapshotStatuses()
  ]);
  const lastCollector = routers
    .map((router) => ({
      observedAt: timestampMilliseconds(router.pairingUpdatedAt),
      value: router.pairingUpdatedAt
    }))
    .filter((entry) => Number.isFinite(entry.observedAt))
    .sort((left, right) => right.observedAt - left.observedAt)[0];
  const age = lastCollector ? Date.now() - lastCollector.observedAt : Infinity;
  const routerSnapshotsFresh = routers.length > 0
    && routerSnapshotStatuses.length === routers.length
    && routerSnapshotStatuses.every((router) => {
      const observedAt = timestampMilliseconds(router.observedAt);
      const snapshotAge = Date.now() - observedAt;
      return Number.isFinite(observedAt) && snapshotAge >= -30000 && snapshotAge <= 60000;
    });
  return {
    enabled: collectorTrackingEnabled,
    collectorOnline: collectorTrackingEnabled && age >= -30000 && age <= 60000,
    routerSnapshotsFresh,
    lastCollectorSeenAt: lastCollector?.value || null,
    devices
  };
}

app.get('/api/admin/collector/devices', requireAdmin, asyncRoute(async (request, response) => {
  const store = await storePromise;
  response.set('Cache-Control', 'no-store').json(await getCollectorDevicesPayload(store));
}));

app.get('/api/admin/tracking', requireAdmin, asyncRoute(async (request, response) => {
  const store = await storePromise;
  const collector = await getCollectorDevicesPayload(store);
  const activeUsers = await store.listActiveUsers(
    currentDayKey(),
    collector.devices,
    collector.routerSnapshotsFresh
  );
  response.set('Cache-Control', 'no-store').json({ activeUsers, collector });
}));

app.get('/api/admin/active-users', requireAdmin, asyncRoute(async (request, response) => {
  const store = await storePromise;
  const collector = await getCollectorDevicesPayload(store);
  const activeUsers = await store.listActiveUsers(
    currentDayKey(),
    collector.devices,
    collector.routerSnapshotsFresh
  );
  response.set('Cache-Control', 'no-store').json(activeUsers);
}));

app.get('/api/admin/records', requireAdmin, asyncRoute(async (request, response) => {
  const date = String(request.query.date || '');
  if (date !== 'all' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return response.status(400).json({ error: 'Provide a date in YYYY-MM-DD format or use all.' });
  }
  const store = await storePromise;
  response.json(await store.listRecords(currentDayKey(), date));
}));

app.delete('/api/admin/records/:id', requireAdmin, asyncRoute(async (request, response) => {
  const id = Number(request.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return response.status(400).json({ error: 'Provide a valid visit record ID.' });
  }
  const store = await storePromise;
  const deleted = await store.deleteVisit(id);
  if (!deleted) return response.status(404).json({ error: 'Visit record not found.' });
  response.status(204).end();
}));

app.get('*', (request, response) => response.sendFile(path.join(__dirname, 'public', 'index.html')));

if (require.main === module) {
  app.listen(port, '0.0.0.0', () => {
    console.log(`QR area tracker running at http://localhost:${port}`);
  });
}

module.exports = app;
