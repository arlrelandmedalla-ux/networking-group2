const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const { chromium } = require('playwright-core');
const {
  createAdminOpenServer,
  createPairingServer,
  findInterfaceForRouter
} = require('./router-pairing');

const localEnvPath = path.join(__dirname, '..', '.env.router-collector');
const ipv4Pattern = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const macPattern = /\b(?:[a-f0-9]{2}[:-]){5}[a-f0-9]{2}\b/i;
const MENU_ITEM_WAIT_MS = 10000;
const MENU_ITEM_POLL_MS = 100;
const DHCP_LEASE_CACHE_MS = 30000;
const MENU_SETTLE_DELAY_MS = 250;
const CONNECTED_DEVICE_TABLE_WAIT_MS = 2000;
const dhcpLeaseCacheByPage = new WeakMap();

function getPageFrames(page) {
  return typeof page.frames === 'function' ? page.frames() : [page];
}

function loadLocalConfig() {
  if (!fs.existsSync(localEnvPath)) return;
  const contents = fs.readFileSync(localEnvPath, 'utf8');
  contents.split(/\r?\n/).forEach((line) => {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (match && !Object.prototype.hasOwnProperty.call(process.env, match[1])) {
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  });
}

function normalizeMac(value) {
  return value.replace(/[:-]/g, '').toLowerCase();
}

function validIpv4(value) {
  const parts = value.split('.');
  return parts.length === 4 && parts.every((part) => /^\d+$/.test(part) && Number(part) <= 255);
}

function isTransientRequestError(error) {
  if (error instanceof TypeError && error.message === 'fetch failed') return true;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return true;
  if (error?.code === 'ERR_NON_JSON_RESPONSE') {
    return error.status === 200
      || error.status === 429
      || (error.status >= 500 && error.status < 600);
  }
  return Number.isInteger(error?.status)
    && (error.status === 429 || (error.status >= 500 && error.status < 600));
}

function parseDhcpRows(rows) {
  const leases = new Map();
  rows.forEach((cells) => {
    const row = cells.join(' ').trim();
    const ipAddress = row.match(ipv4Pattern)?.[0];
    const macAddress = row.match(macPattern)?.[0];
    if (ipAddress && macAddress && validIpv4(ipAddress)) {
      leases.set(ipAddress, normalizeMac(macAddress));
    }
  });
  return leases;
}

function parseConnectedRows(rows, leases, deviceIdSecret) {
  const devices = new Map();
  rows.forEach((cells) => {
    const row = cells.join(' ').replace(/\s+/g, ' ').trim();
    const ipAddress = row.match(ipv4Pattern)?.[0];
    if (!ipAddress || !validIpv4(ipAddress)) return;
    const mac = leases.get(ipAddress);
    if (!mac) return;

    const connectionMatch = row.match(/\b(Wired|Wireless)\b/i);
    const connectionType = connectionMatch
      ? connectionMatch[1][0].toUpperCase() + connectionMatch[1].slice(1).toLowerCase()
      : 'Unknown';
    const deviceName = (cells[0] || row)
      .replace(ipv4Pattern, '')
      .replace(/\b(Wired|Wireless)\b/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'Unknown device';
    const deviceId = crypto.createHmac('sha256', deviceIdSecret).update(mac).digest('hex');
    devices.set(deviceId, {
      deviceId,
      deviceSuffix: mac.slice(-4),
      deviceName,
      ipAddress,
      connectionType
    });
  });
  return [...devices.values()];
}

async function visibleText(page, text) {
  const selector = 'li, a, button, [role="button"], [role="menuitem"], tr, td, th, [role="row"], [role="cell"], div, span';
  const deadline = Date.now() + MENU_ITEM_WAIT_MS;
  while (true) {
    for (const frame of getPageFrames(page)) {
      const matches = await frame.locator(selector)
        .evaluateAll((elements, expected) => elements
          .map((element, index) => ({ element, index, text: element.innerText?.trim() || '' }))
          .filter(({ element, text }) => element.getClientRects().length > 0
            && text.split(/\s+/).join(' ') === expected)
          .map(({ index }) => index), text);
      for (const index of matches) {
        const match = frame.locator(selector).nth(index);
        if (await match.isVisible()) return match;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await page.waitForTimeout(Math.min(MENU_ITEM_POLL_MS, remaining));
  }
  throw new Error(`Router menu item "${text}" was not found or visible.`);
}

async function clickMenuPath(page, labels) {
  for (const label of labels) {
    await (await visibleText(page, label)).click({ timeout: 10000, noWaitAfter: true });
    await page.waitForTimeout(MENU_SETTLE_DELAY_MS);
  }
}

async function openConnectedDevicesCard(page) {
  const clickConnectedDevicesCard = async () => {
    for (const frame of getPageFrames(page)) {
      const card = frame.getByText('Connected Devices', { exact: false })
        .filter({ hasText: 'Connected Devices' })
        .first();
      if (await card.count() && await card.isVisible()) {
        await card.click({ timeout: 10000, noWaitAfter: true });
        return true;
      }
    }
    return false;
  };
  if (!await clickConnectedDevicesCard()) {
    await clickMenuPath(page, ['Basic']);
    await clickConnectedDevicesCard();
  }
}

async function returnToBasicConnectedDevices(page) {
  await clickMenuPath(page, ['Basic']);
  await openConnectedDevicesCard(page);
}

async function waitForManualLogin(page, routerIp) {
  const selector = '#lgPwd, input[type="password"], input[name*="pwd" i], input[name*="pass" i]';
  for (const frame of getPageFrames(page)) {
    const passwordInputs = frame.locator(selector);
    const passwordInputCount = await passwordInputs.count();
    let hasVisiblePasswordInput = false;
    for (let index = 0; index < passwordInputCount; index += 1) {
      if (await passwordInputs.nth(index).isVisible()) {
        hasVisiblePasswordInput = true;
        break;
      }
    }
    if (!hasVisiblePasswordInput) continue;

    console.log(`Sign in to router ${routerIp} in the opened Chrome window. The collector will not read or save the password.`);
    await frame.waitForFunction((inputSelector) => Array.from(document.querySelectorAll(inputSelector))
      .every((input) => !input.getClientRects().length
        || getComputedStyle(input).visibility === 'hidden'), selector, { timeout: 5 * 60 * 1000 });
    return;
  }
}

async function readTableRows(page) {
  const rowsByFrame = await Promise.all(getPageFrames(page).map((frame) => frame.locator('tr, [role="row"], li')
    .evaluateAll((rows) => rows
      .filter((row) => row.getClientRects().length > 0)
      .map((row) => {
        const cells = Array.from(row.querySelectorAll('th, td, [role="cell"]'))
          .map((cell) => cell.innerText.trim())
          .filter(Boolean);
        if (cells.length) return cells;
        if (row.matches('li')) {
          const text = row.innerText.trim();
          return text ? text.split(/\n+/).map((line) => line.trim()).filter(Boolean) : [];
        }
        return [];
      })
      .filter((cells) => cells.length > 0))));
  return rowsByFrame.flat();
}

async function readConnectedDeviceRows(page, routerIp) {
  const deadline = Date.now() + CONNECTED_DEVICE_TABLE_WAIT_MS;
  while (true) {
    const activeRows = await readTableRows(page);
    const activeRowsWithIp = activeRows.filter((cells) => ipv4Pattern.test(cells.join(' ')));
    const activeText = (await Promise.all(getPageFrames(page)
      .map((frame) => frame.locator('body').innerText()))).join('\n');
    const connectedCount = activeText.match(/Connected Devices\s*(?:[:(]|\s)\s*(\d+)/i);
    if (activeRowsWithIp.length || (connectedCount && Number(connectedCount[1]) === 0)) {
      return activeRowsWithIp;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await page.waitForTimeout(Math.min(MENU_ITEM_POLL_MS, remaining));
  }
  throw new Error(`Could not read the connected-device table on router ${routerIp}; no empty-device count was shown.`);
}

async function collectRouterDevices(page, routerIp) {
  await waitForManualLogin(page, routerIp);
  await openConnectedDevicesCard(page);
  const activeRowsWithIp = await readConnectedDeviceRows(page, routerIp);
  if (!activeRowsWithIp.length) return [];
  let leaseCache = dhcpLeaseCacheByPage.get(page);
  const activeIps = activeRowsWithIp
    .map((cells) => cells.join(' ').match(ipv4Pattern)?.[0])
    .filter(Boolean);
  const shouldRefreshLeases = !leaseCache
    || Date.now() - leaseCache.updatedAt >= DHCP_LEASE_CACHE_MS
    || activeIps.some((ipAddress) => !leaseCache.leases.has(ipAddress));
  let returnToConnectedDevices = false;
  try {
    if (shouldRefreshLeases) {
      returnToConnectedDevices = true;
      await clickMenuPath(page, ['Advanced', 'Network', 'DHCP Server']);
      const leaseRows = await readTableRows(page);
      leaseCache = { leases: parseDhcpRows(leaseRows), updatedAt: Date.now() };
      dhcpLeaseCacheByPage.set(page, leaseCache);
    }

    const devices = parseConnectedRows(activeRowsWithIp, leaseCache.leases, process.env.COLLECTOR_SECRET);
    if (!devices.length) {
      throw new Error(`No active-device rows on router ${routerIp} matched a DHCP lease; snapshot was not sent.`);
    }
    return devices;
  } finally {
    if (returnToConnectedDevices) await returnToBasicConnectedDevices(page);
  }
}

async function requestJson(baseUrl, secret, route, options = {}, fetchImpl = (...args) => fetch(...args)) {
  const response = await fetchImpl(new URL(route, baseUrl), {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${secret}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    const error = new Error(
      `Collector API returned a non-JSON response (HTTP ${response.status}, ${response.headers.get('content-type') || 'unknown content type'}).`
    );
    error.status = response.status;
    error.code = 'ERR_NON_JSON_RESPONSE';
    throw error;
  }
  if (!response.ok) {
    const error = new Error(payload.error || `Collector API returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function prioritizeRefreshRequests(routers, processedRefreshRequests) {
  return [...routers].sort((left, right) => {
    const leftPending = left.refreshRequestId
      && processedRefreshRequests.get(left.ipAddress) !== left.refreshRequestId;
    const rightPending = right.refreshRequestId
      && processedRefreshRequests.get(right.ipAddress) !== right.refreshRequestId;
    return Number(rightPending) - Number(leftPending);
  });
}

function getRoutersToScan(routers, routersWithoutLocalInterface, activatedRouters, processedRefreshRequests) {
  const eligibleRouters = routers.filter((router) => (
    !routersWithoutLocalInterface.has(router.ipAddress)
    && activatedRouters.has(router.ipAddress)
  ));
  return prioritizeRefreshRequests(eligibleRouters, processedRefreshRequests);
}

async function scanRoutersConcurrently(routers, scanRouter) {
  await Promise.all(routers.map((router) => scanRouter(router)));
}

function getNextCycleDelayMs(interval, cycleStartedAt, now = Date.now()) {
  return Math.max(0, interval - (now - cycleStartedAt));
}

function routerUrl(ipAddress) {
  return `http://${ipAddress}/`;
}

function singleFlight(pendingOperations, key, operation) {
  const pending = pendingOperations.get(key);
  if (pending) return pending;

  let promise;
  promise = Promise.resolve().then(operation).finally(() => {
    if (pendingOperations.get(key) === promise) pendingOperations.delete(key);
  });
  pendingOperations.set(key, promise);
  return promise;
}

async function getOrCreateRouterContext(contexts, routerIp, onClose, options = {}) {
  const existingContext = contexts.get(routerIp);
  if (existingContext) return existingContext;

  const pendingLaunches = options.pendingLaunches || new Map();
  const profileRoot = options.profileRoot || path.join(__dirname, '..', '.router-collector-data');
  const launchContext = options.launchContext
    || ((profileDir, launchOptions) => chromium.launchPersistentContext(profileDir, launchOptions));
  return singleFlight(pendingLaunches, routerIp, async () => {
    const profileDir = path.join(profileRoot, routerIp.replace(/[^0-9.]/g, '-'));
    fs.mkdirSync(profileDir, { recursive: true });
    const context = await launchContext(profileDir, {
      channel: 'chrome',
      headless: false
    });
    return rememberRouterContext(contexts, routerIp, context, onClose);
  });
}

function pageIsOnRouter(page, routerIp) {
  try {
    return new URL(page.url()).hostname === routerIp;
  } catch {
    return false;
  }
}

async function pageHasRouterMenu(page) {
  for (const frame of getPageFrames(page)) {
    const text = await frame.locator('body').innerText();
    if (/\bBasic\b/.test(text) && /\bAdvanced\b/.test(text) && /\bLog out\b/.test(text)) {
      return true;
    }
  }
  return false;
}

async function navigateRouterPage(page, routerIp, options = {}) {
  const pendingNavigations = options.pendingNavigations || new Map();
  const failedNavigations = options.failedNavigations || new Set();
  const pending = pendingNavigations.get(routerIp);
  if (pending) return pending;
  if (failedNavigations.has(routerIp) && !options.retryFailed) return page;
  if (pageIsOnRouter(page, routerIp) && (!failedNavigations.has(routerIp) || !options.retryFailed)) {
    return page;
  }

  return singleFlight(pendingNavigations, routerIp, async () => {
    try {
      await page.goto(routerUrl(routerIp), { waitUntil: 'commit', timeout: 15000 });
      failedNavigations.delete(routerIp);
      return page;
    } catch (error) {
      failedNavigations.add(routerIp);
      throw error;
    }
  });
}

async function getOrCreateRouterPage(context, routerIp, options = {}) {
  const pendingPages = options.pendingPages || new Map();
  const pendingNavigations = options.pendingNavigations || new Map();
  const failedNavigations = options.failedNavigations || new Set();
  const pages = context.pages();
  const routerPages = pages.filter((candidate) => pageIsOnRouter(candidate, routerIp));
  let page;
  if (options.navigate !== false) {
    for (const candidate of routerPages) {
      if (await pageHasRouterMenu(candidate)) {
        page = candidate;
        break;
      }
    }
  }
  page = page || routerPages[0] || pages[0] || await singleFlight(
    pendingPages,
    routerIp,
    () => context.newPage()
  );
  if (options.navigate !== false) {
    await navigateRouterPage(page, routerIp, { pendingNavigations, failedNavigations });
  }
  return page;
}

async function openCollectorRouterWindow(contexts, routerIp, options = {}) {
  const {
    activatedRouters,
    onClose,
    onNavigationError = (error) => console.error(error.message),
    pendingLaunches = new Map(),
    pendingPages = new Map(),
    pendingNavigations = new Map(),
    failedNavigations = new Set()
  } = options;
  if (activatedRouters) activatedRouters.add(routerIp);

  try {
    const context = await getOrCreateRouterContext(contexts, routerIp, onClose, { pendingLaunches });
    const page = await getOrCreateRouterPage(context, routerIp, {
      pendingPages,
      pendingNavigations,
      failedNavigations,
      navigate: false
    });
    navigateRouterPage(page, routerIp, {
      pendingNavigations,
      failedNavigations,
      retryFailed: true
    }).catch(onNavigationError);
    await Promise.resolve();
    await page.bringToFront();
    return page;
  } catch (error) {
    if (!contexts.has(routerIp) && activatedRouters) activatedRouters.delete(routerIp);
    throw error;
  }
}

function rememberRouterContext(contexts, routerIp, context, onClose) {
  contexts.set(routerIp, context);
  context.once('close', () => {
    if (contexts.get(routerIp) !== context) return;
    contexts.delete(routerIp);
    if (onClose) onClose();
  });
  return context;
}

function configureFileLogging() {
  const logPath = path.join(__dirname, '..', 'router-collector-task.log');
  fs.appendFileSync(logPath, `\r\n=== Collector started: ${new Date().toISOString()} ===\r\n`, 'utf8');
  for (const method of ['log', 'error']) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      const message = util.format(...args);
      fs.appendFileSync(
        logPath,
        `${new Date().toISOString()} ${method.toUpperCase()} ${message}\r\n`,
        'utf8'
      );
      original(...args);
    };
  }
}

async function main() {
  loadLocalConfig();
  const appUrl = String(process.env.COLLECTOR_APP_URL || '').trim();
  const secret = String(process.env.COLLECTOR_SECRET || '');
  const interval = Number(process.env.COLLECTOR_INTERVAL_MS || 3000);
  const pairingPort = Number(process.env.COLLECTOR_PAIRING_PORT || 3180);
  if (!appUrl || !/^https?:\/\//i.test(appUrl)) throw new Error('Set COLLECTOR_APP_URL to the deployed app URL.');
  if (Buffer.byteLength(secret) < 32) throw new Error('Set COLLECTOR_SECRET to the same random secret as ROUTER_COLLECTOR_SECRET (32 bytes minimum).');
  if (!Number.isSafeInteger(interval) || interval < 3000) throw new Error('COLLECTOR_INTERVAL_MS must be an integer of at least 3000.');
  if (!Number.isSafeInteger(pairingPort) || pairingPort < 1024 || pairingPort > 65535) {
    throw new Error('COLLECTOR_PAIRING_PORT must be an integer between 1024 and 65535.');
  }

  const baseUrl = new URL(appUrl).toString().replace(/\/+$/, '');
  const contexts = new Map();
  const configuredRouters = new Map();
  const pairingSnapshots = new Map();
  const pairingServers = new Map();
  const processedRefreshRequests = new Map();
  const activatedRouters = new Set();
  const pendingLaunches = new Map();
  const pendingPages = new Map();
  const pendingNavigations = new Map();
  const failedNavigations = new Set();
  const pageOptions = { pendingPages, pendingNavigations, failedNavigations };
  const adminOpenServer = createAdminOpenServer({
    allowedOrigin: new URL(baseUrl).origin,
    openRouterAdmin: (routerIp) => {
      const router = configuredRouters.get(routerIp);
      if (!router) throw new Error(`Router ${routerIp} is not configured.`);
      return openCollectorRouterWindow(contexts, router.ipAddress, {
        activatedRouters,
        onClose: () => activatedRouters.delete(routerIp),
        onNavigationError: (error) => console.error(
          `${router.areaName} (${routerIp}) router page did not load: ${error.message}`
        ),
        pendingLaunches,
        ...pageOptions
      });
    }
  });
  let adminOpenServerListening = false;
  let stopping = false;
  process.once('SIGINT', () => { stopping = true; });
  process.once('SIGTERM', () => { stopping = true; });

  try {
    await new Promise((resolve, reject) => {
      adminOpenServer.once('error', reject);
      adminOpenServer.listen(pairingPort, '127.0.0.1', () => {
        adminOpenServer.removeListener('error', reject);
        adminOpenServerListening = true;
        resolve();
      });
    });
    console.log(`Router admin control endpoint is ready at http://127.0.0.1:${pairingPort}.`);
    console.log('Router collector is running in the background. Click a saved router IP in QR Admin to open and sign in to that router.');
    while (!stopping) {
      const cycleStartedAt = Date.now();
      let routers;
      try {
        ({ routers } = await requestJson(baseUrl, secret, '/api/collector/config'));
      } catch (error) {
        if (!isTransientRequestError(error)) throw error;
        console.error(`Could not reach the app server: ${error.message}; retrying in ${interval}ms.`);
        await new Promise((resolve) => setTimeout(resolve, interval));
        continue;
      }
      if (!routers.length) throw new Error('No router LAN IPs are configured in the admin dashboard.');

      configuredRouters.clear();
      for (const router of routers) configuredRouters.set(router.ipAddress, router);
      const configuredIps = new Set(routers.map((router) => router.ipAddress));
      for (const [ipAddress, context] of contexts) {
        if (!configuredIps.has(ipAddress)) {
          await context.close();
          contexts.delete(ipAddress);
          processedRefreshRequests.delete(ipAddress);
          activatedRouters.delete(ipAddress);
          failedNavigations.delete(ipAddress);
        }
      }
      for (const [ipAddress, pairing] of pairingServers) {
        if (!configuredIps.has(ipAddress)) {
          await new Promise((resolve) => pairing.server.close(resolve));
          pairingServers.delete(ipAddress);
          pairingSnapshots.delete(ipAddress);
        }
      }

      const pairingEndpoints = [];
      const routersWithoutLocalInterface = new Set();
      for (const router of routers) {
        const localInterface = findInterfaceForRouter(router.ipAddress);
        const existing = pairingServers.get(router.ipAddress);
        if (!localInterface) {
          routersWithoutLocalInterface.add(router.ipAddress);
          if (existing) {
            await new Promise((resolve) => existing.server.close(resolve));
            pairingServers.delete(router.ipAddress);
          }
          console.error(`${router.areaName}: no local IPv4 interface found for router ${router.ipAddress}; visitor pairing is unavailable.`);
          pairingEndpoints.push({ routerIp: router.ipAddress, pairingUrl: null });
          continue;
        }

        if (!existing || existing.address !== localInterface.address) {
          if (existing) await new Promise((resolve) => existing.server.close(resolve));
          const server = createPairingServer({
            routerIp: router.ipAddress,
            areaName: router.areaName,
            allowedOrigin: new URL(baseUrl).origin,
            getSnapshot: () => pairingSnapshots.get(router.ipAddress),
            pairDevice: ({ token, deviceId, routerIp }) => requestJson(baseUrl, secret, '/api/collector/pair', {
              method: 'POST',
              body: { token, deviceId, routerIp }
            })
          });
          await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(pairingPort, localInterface.address, () => {
              server.removeListener('error', reject);
              resolve();
            });
          });
          pairingServers.set(router.ipAddress, { server, address: localInterface.address });
          console.log(`${router.areaName} phone-pairing endpoint is ready at http://${localInterface.address}:${pairingPort}.`);
        }
        pairingEndpoints.push({
          routerIp: router.ipAddress,
          pairingUrl: `http://${localInterface.address}:${pairingPort}`
        });
      }
      try {
        await requestJson(baseUrl, secret, '/api/collector/pairing-urls', {
          method: 'POST',
          body: { routers: pairingEndpoints }
        });
      } catch (error) {
        if (!isTransientRequestError(error)) throw error;
        console.error(`Could not publish phone-pairing URLs: ${error.message}; retrying in ${interval}ms.`);
        await new Promise((resolve) => setTimeout(resolve, interval));
        continue;
      }

      const routersToScan = getRoutersToScan(
        routers,
        routersWithoutLocalInterface,
        activatedRouters,
        processedRefreshRequests
      );
      await scanRoutersConcurrently(routersToScan, async (router) => {
        const refreshRequestId = router.refreshRequestId;
        const refreshRequested = refreshRequestId
          && processedRefreshRequests.get(router.ipAddress) !== refreshRequestId;
        try {
          const context = await getOrCreateRouterContext(
            contexts,
            router.ipAddress,
            () => activatedRouters.delete(router.ipAddress),
            { pendingLaunches }
          );
          const page = await getOrCreateRouterPage(context, router.ipAddress, pageOptions);
          const devices = await collectRouterDevices(page, router.ipAddress);
          const result = await requestJson(baseUrl, secret, '/api/collector/snapshot', {
            method: 'POST',
            body: { routerIp: router.ipAddress, devices }
          });
          pairingSnapshots.set(router.ipAddress, { observedAt: Date.now(), devices });
          console.log(`${result.areaName}: ${result.deviceCount} connected device(s) recorded.`);
        } catch (error) {
          console.error(`${router.areaName} (${router.ipAddress}) was not updated: ${error.message}`);
        } finally {
          if (refreshRequested) processedRefreshRequests.set(router.ipAddress, refreshRequestId);
        }
      });
      const delay = getNextCycleDelayMs(interval, cycleStartedAt);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    }
  } finally {
    try {
      const { routers } = await requestJson(baseUrl, secret, '/api/collector/config');
      await requestJson(baseUrl, secret, '/api/collector/pairing-urls', {
        method: 'POST',
        body: { routers: routers.map((router) => ({ routerIp: router.ipAddress, pairingUrl: null })) }
      });
    } catch (error) {
      console.error(`Could not clear published phone-pairing URLs: ${error.message}`);
    }
    const serverClosures = [...pairingServers.values()].map(
      (pairing) => new Promise((resolve) => pairing.server.close(resolve))
    );
    if (adminOpenServerListening) {
      serverClosures.push(new Promise((resolve) => adminOpenServer.close(resolve)));
    }
    await Promise.all([
      ...[...contexts.values()].map((context) => context.close()),
      ...serverClosures
    ]);
  }
}

if (require.main === module) {
  configureFileLogging();
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  normalizeMac,
  isTransientRequestError,
  prioritizeRefreshRequests,
  getRoutersToScan,
  scanRoutersConcurrently,
  getNextCycleDelayMs,
  parseConnectedRows,
  parseDhcpRows,
  validIpv4,
  visibleText,
  collectRouterDevices,
  getOrCreateRouterContext,
  getOrCreateRouterPage,
  navigateRouterPage,
  openCollectorRouterWindow,
  openConnectedDevicesCard,
  waitForManualLogin,
  rememberRouterContext,
  requestJson
};
