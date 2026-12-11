const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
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
} = require('../scripts/router-collector');

test('collector skips the Basic menu when the connected devices card is already shown', async () => {
  const calls = [];
  const card = {
    filter: () => card,
    first: () => card,
    count: async () => 1,
    isVisible: async () => true,
    click: async (options) => calls.push(options)
  };
  const page = {
    getByText: (text, options) => {
      assert.equal(text, 'Connected Devices');
      assert.deepEqual(options, { exact: false });
      return card;
    },
    locator: () => {
      throw new Error('Should not try to find the Basic menu when its card is already visible.');
    }
  };

  await openConnectedDevicesCard(page);

  assert.deepEqual(calls, [{ timeout: 10000, noWaitAfter: true }]);
});

test('collector finds the connected devices card inside a router frame', async () => {
  const calls = [];
  const card = {
    filter: () => card,
    first: () => card,
    count: async () => 1,
    isVisible: async () => true,
    click: async (options) => calls.push(options)
  };
  const mainPage = {
    getByText: () => ({ filter: () => ({ first: () => ({ count: async () => 0 }) }) }),
    frames: () => [mainPage, frame]
  };
  const frame = {
    getByText: () => card
  };

  await openConnectedDevicesCard(mainPage);

  assert.deepEqual(calls, [{ timeout: 10000, noWaitAfter: true }]);
});

test('collector waits for a visible router password field to disappear before scanning', async () => {
  const selector = '#lgPwd, input[type="password"], input[name*="pwd" i], input[name*="pass" i]';
  let releaseWait;
  let completed = false;
  const frame = {
    locator: (actualSelector) => {
      assert.equal(actualSelector, selector);
      return {
        count: async () => 1,
        nth: (index) => {
          assert.equal(index, 0);
          return { isVisible: async () => true };
        }
      };
    },
    waitForFunction: async (predicate, actualSelector, options) => {
      assert.equal(typeof predicate, 'function');
      assert.equal(actualSelector, selector);
      assert.deepEqual(options, { timeout: 5 * 60 * 1000 });
      await new Promise((resolve) => { releaseWait = resolve; });
    }
  };
  const waiting = waitForManualLogin({ frames: () => [frame] }, '192.168.2.1')
    .then(() => { completed = true; });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, false);
  releaseWait();
  await waiting;
  assert.equal(completed, true);
});

test('collector opens the router page when a persistent context has no open tabs', async () => {
  const navigations = [];
  const page = {
    url: () => 'about:blank',
    waitForTimeout: async () => {},
    goto: async (...args) => navigations.push(args)
  };
  const context = {
    pages: () => [],
    newPage: async () => page
  };

  assert.equal(await getOrCreateRouterPage(context, '192.168.3.1'), page);
  assert.deepEqual(navigations, [[
    'http://192.168.3.1/',
    { waitUntil: 'commit', timeout: 15000 }
  ]]);
});

test('collector focuses a router tab without waiting for its menu to load', async () => {
  const routerIp = '192.168.3.1';
  const page = { url: () => `http://${routerIp}/` };
  page.frames = () => [page];
  page.locator = () => ({
    innerText: async () => { throw new Error('Opening a router should not wait for the menu.'); }
  });
  const context = {
    pages: () => [page],
    newPage: async () => { throw new Error('Should reuse the router tab.'); }
  };

  assert.equal(await getOrCreateRouterPage(context, routerIp, { navigate: false }), page);
});

test('collector selects a restored router tab that has the admin menu', async () => {
  const routerIp = '192.168.3.1';
  const stalePage = {
    url: () => `http://${routerIp}/`,
    frames: () => [stalePage],
    locator: () => ({ innerText: async () => '' })
  };
  const readyPage = {
    url: () => `http://${routerIp}/`,
    frames: () => [readyPage],
    locator: () => ({ innerText: async () => 'Basic Advanced Log out' })
  };
  const context = {
    pages: () => [stalePage, readyPage],
    newPage: async () => { throw new Error('Should reuse a restored router tab.'); }
  };

  assert.equal(await getOrCreateRouterPage(context, routerIp), readyPage);
});

test('collector shares one Chrome launch when a router is opened during a scan', async (t) => {
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-router-context-'));
  t.after(() => fs.rmSync(profileRoot, { recursive: true, force: true }));
  const contexts = new Map();
  const pendingLaunches = new Map();
  let releaseLaunch;
  let launchCount = 0;
  const context = {
    once: (event, handler) => {
      assert.equal(event, 'close');
      context.closeHandler = handler;
    }
  };
  const options = {
    pendingLaunches,
    profileRoot,
    launchContext: async (profileDir, launchOptions) => {
      launchCount += 1;
      assert.ok(profileDir.startsWith(profileRoot));
      assert.deepEqual(launchOptions, { channel: 'chrome', headless: false });
      await new Promise((resolve) => { releaseLaunch = resolve; });
      return context;
    }
  };

  const firstLaunch = getOrCreateRouterContext(contexts, '192.168.2.1', null, options);
  const secondLaunch = getOrCreateRouterContext(contexts, '192.168.2.1', null, options);
  await new Promise(setImmediate);
  assert.equal(launchCount, 1);
  releaseLaunch();
  const [firstContext, secondContext] = await Promise.all([firstLaunch, secondLaunch]);
  assert.equal(firstContext, context);
  assert.equal(secondContext, context);
  assert.equal(contexts.get('192.168.2.1'), context);
});

test('collector creates only one router tab for concurrent requests', async () => {
  let releasePage;
  let pageCreations = 0;
  const page = { url: () => 'about:blank' };
  const context = {
    pages: () => [],
    newPage: async () => {
      pageCreations += 1;
      await new Promise((resolve) => { releasePage = resolve; });
      return page;
    }
  };
  const options = { pendingPages: new Map(), navigate: false };
  const firstPage = getOrCreateRouterPage(context, '192.168.3.1', options);
  const secondPage = getOrCreateRouterPage(context, '192.168.3.1', options);

  await new Promise(setImmediate);
  assert.equal(pageCreations, 1);
  releasePage();
  const [first, second] = await Promise.all([firstPage, secondPage]);
  assert.equal(first, page);
  assert.equal(second, page);
});

test('collector shows the Chrome window before slow router navigation finishes', async () => {
  let releaseNavigation;
  let navigationStarted = false;
  let navigationFinished = false;
  let broughtToFront = false;
  const actionOrder = [];
  const page = {
    url: () => 'about:blank',
    goto: async () => {
      navigationStarted = true;
      actionOrder.push('navigate');
      await new Promise((resolve) => { releaseNavigation = resolve; });
      navigationFinished = true;
    },
    bringToFront: async () => {
      broughtToFront = true;
      actionOrder.push('focus');
    }
  };
  const routerIp = '192.168.2.1';
  const contexts = new Map([[routerIp, {
    pages: () => [],
    newPage: async () => page
  }]]);
  const options = {
    activatedRouters: new Set(),
    pendingLaunches: new Map(),
    pendingPages: new Map(),
    pendingNavigations: new Map(),
    failedNavigations: new Set()
  };

  assert.equal(await openCollectorRouterWindow(contexts, routerIp, options), page);
  await new Promise(setImmediate);
  assert.equal(options.activatedRouters.has(routerIp), true);
  assert.equal(broughtToFront, true);
  assert.equal(navigationStarted, true);
  assert.equal(navigationFinished, false);
  assert.deepEqual(actionOrder, ['navigate', 'focus']);
  releaseNavigation();
  await new Promise(setImmediate);
  assert.equal(navigationFinished, true);
});

test('collector retries a failed router navigation on a later explicit open', async () => {
  let pageUrl = 'about:blank';
  let navigations = 0;
  const routerIp = '192.168.3.1';
  const page = {
    url: () => pageUrl,
    goto: async () => {
      navigations += 1;
      pageUrl = `http://${routerIp}/`;
      if (navigations === 1) throw new Error('Router did not respond.');
    }
  };
  const options = { pendingNavigations: new Map(), failedNavigations: new Set() };

  await assert.rejects(navigateRouterPage(page, routerIp, options), /Router did not respond/);
  assert.equal(options.failedNavigations.has(routerIp), true);
  assert.equal(await navigateRouterPage(page, routerIp, options), page);
  assert.equal(navigations, 1);
  assert.equal(await navigateRouterPage(page, routerIp, { ...options, retryFailed: true }), page);
  assert.equal(options.failedNavigations.has(routerIp), false);
  assert.equal(navigations, 2);
});

test('collector waits for router menu items that appear after navigation', async () => {
  let menuSearches = 0;
  let waits = 0;
  const selector = 'li, a, button, [role="button"], [role="menuitem"], tr, td, th, [role="row"], [role="cell"], div, span';
  const page = {
    frames: () => [page],
    waitForTimeout: async () => { waits += 1; },
    locator: (actualSelector) => {
      assert.equal(actualSelector, selector);
      return {
        evaluateAll: async (_callback, expected) => {
          assert.equal(expected, 'Network');
          menuSearches += 1;
          return menuSearches < 3 ? [] : [0];
        },
        nth: () => ({ isVisible: async () => true })
      };
    }
  };

  assert.ok(await visibleText(page, 'Network'));
  assert.equal(menuSearches, 3);
  assert.equal(waits, 2);
});

test('collector updates connected devices without reloading and leaves the router on Basic', async () => {
  const originalSecret = process.env.COLLECTOR_SECRET;
  process.env.COLLECTOR_SECRET = 'a-secure-collector-secret-that-is-long-enough';
  let view = 'basic';
  let menuLabel = '';
  let connectedRows = [];
  let dhcpRows = [['Phone', '02-00-00-00-00-01', '192.168.2.102']];
  let advancedVisits = 0;
  let basicVisits = 0;
  let connectedTableWaits = 0;
  const menuSelector = 'li, a, button, [role="button"], [role="menuitem"], tr, td, th, [role="row"], [role="cell"], div, span';
  const page = {
    frames: () => [page],
    reload: async () => { throw new Error('The collector must not reload the router page.'); },
    waitForTimeout: async () => {
      if (view === 'connected' && !connectedRows.length) {
        connectedTableWaits += 1;
        connectedRows = [['Phone', '192.168.2.102', 'Wireless']];
      }
    },
    getByText: () => {
      const card = {
        filter: () => card,
        first: () => card,
        count: async () => Number(view === 'basic'),
        isVisible: async () => view === 'basic',
        click: async (options) => {
          assert.equal(options.noWaitAfter, true);
          view = 'connected';
        }
      };
      return card;
    },
    locator: (selector) => {
      if (selector.startsWith('#lgPwd')) {
        return { count: async () => 0 };
      }
      if (selector === 'tr, [role="row"], li') {
        return {
          evaluateAll: async () => view === 'dhcp' ? dhcpRows : view === 'connected' ? connectedRows : []
        };
      }
      if (selector === 'body') {
        return { innerText: async () => view === 'connected' ? 'Connected Devices 1' : '' };
      }
      assert.equal(selector, menuSelector);
      return {
        evaluateAll: async (_callback, expected) => {
          menuLabel = expected;
          return [0];
        },
        nth: () => ({
          isVisible: async () => true,
          click: async (options) => {
            assert.equal(options.noWaitAfter, true);
            if (menuLabel === 'Basic') {
              basicVisits += 1;
              view = 'basic';
            }
            if (menuLabel === 'Advanced') {
              advancedVisits += 1;
              view = 'advanced';
            }
            if (menuLabel === 'Network') view = 'network';
            if (menuLabel === 'DHCP Server') view = 'dhcp';
          }
        })
      };
    }
  };

  try {
    const first = await collectRouterDevices(page, '192.168.2.1');
    assert.equal(first.length, 1);
    assert.equal(connectedTableWaits, 1);
    assert.equal(view, 'connected');
    assert.equal(basicVisits, 1);

    await collectRouterDevices(page, '192.168.2.1');
    assert.equal(advancedVisits, 1);
    assert.equal(basicVisits, 2);
    assert.equal(view, 'connected');

    connectedRows = [['New Phone', '192.168.2.103', 'Wireless']];
    dhcpRows = [
      ['Phone', '02-00-00-00-00-01', '192.168.2.102'],
      ['New Phone', '02-00-00-00-00-02', '192.168.2.103']
    ];
    const updated = await collectRouterDevices(page, '192.168.2.1');
    assert.equal(updated[0].deviceName, 'New Phone');
    assert.equal(advancedVisits, 2);
    assert.equal(basicVisits, 4);
    assert.equal(view, 'connected');
  } finally {
    if (originalSecret === undefined) delete process.env.COLLECTOR_SECRET;
    else process.env.COLLECTOR_SECRET = originalSecret;
  }
});

test('collector removes closed browser contexts so it can relaunch them', () => {
  const contexts = new Map();
  const closeHandlers = [];
  const createContext = () => ({
    once: (event, handler) => {
      assert.equal(event, 'close');
      closeHandlers.push(handler);
    }
  });
  const oldContext = createContext();
  const currentContext = createContext();
  const activatedRouters = new Set(['192.168.2.1']);

  rememberRouterContext(contexts, '192.168.2.1', oldContext, () => activatedRouters.delete('192.168.2.1'));
  rememberRouterContext(contexts, '192.168.2.1', currentContext, () => activatedRouters.delete('192.168.2.1'));
  closeHandlers[0]();
  assert.equal(contexts.get('192.168.2.1'), currentContext);
  assert.equal(activatedRouters.has('192.168.2.1'), true);
  closeHandlers[1]();
  assert.equal(contexts.has('192.168.2.1'), false);
  assert.equal(activatedRouters.has('192.168.2.1'), false);
});

test('collector retries transient API failures but not configuration or authentication errors', () => {
  assert.equal(isTransientRequestError(new TypeError('fetch failed')), true);
  assert.equal(isTransientRequestError(Object.assign(new Error('Unavailable'), { status: 503 })), true);
  assert.equal(isTransientRequestError(Object.assign(new Error('Unauthorized'), { status: 401 })), false);
  assert.equal(isTransientRequestError(Object.assign(new Error('HTML response'), {
    code: 'ERR_NON_JSON_RESPONSE',
    status: 200
  })), true);
  assert.equal(isTransientRequestError(Object.assign(new Error('Unauthorized HTML response'), {
    code: 'ERR_NON_JSON_RESPONSE',
    status: 401
  })), false);
  assert.equal(isTransientRequestError(new TypeError('Invalid URL')), false);
});

test('collector reports non-JSON app responses without exposing the response body', async () => {
  await assert.rejects(
    requestJson('https://tracker.example', 'secret', '/api/collector/config', {}, async () => new Response(
      '<!doctype html><title>Temporary error</title>',
      { status: 200, headers: { 'Content-Type': 'text/html' } }
    )),
    (error) => {
      assert.equal(error.code, 'ERR_NON_JSON_RESPONSE');
      assert.equal(error.status, 200);
      assert.match(error.message, /HTTP 200, text\/html/);
      assert.doesNotMatch(error.message, /Temporary error/);
      assert.equal(isTransientRequestError(error), true);
      return true;
    }
  );
});

test('collector prioritizes each newly requested router refresh once', () => {
  const routers = [
    { ipAddress: '192.168.2.1', refreshRequestId: null },
    { ipAddress: '192.168.3.1', refreshRequestId: 'refresh-2' }
  ];

  assert.deepEqual(
    prioritizeRefreshRequests(routers, new Map()).map((router) => router.ipAddress),
    ['192.168.3.1', '192.168.2.1']
  );
  assert.deepEqual(
    prioritizeRefreshRequests(routers, new Map([['192.168.3.1', 'refresh-2']])).map((router) => router.ipAddress),
    ['192.168.2.1', '192.168.3.1']
  );
});

test('collector scans only routers opened from the admin IP links', () => {
  const routers = [
    { ipAddress: '192.168.2.1' },
    { ipAddress: '192.168.3.1' }
  ];

  assert.deepEqual(getRoutersToScan(routers, new Set(), new Set(), new Map()), []);
  assert.deepEqual(
    getRoutersToScan(routers, new Set(), new Set(['192.168.3.1']), new Map()),
    [{ ipAddress: '192.168.3.1' }]
  );
  assert.deepEqual(
    getRoutersToScan(routers, new Set(['192.168.3.1']), new Set(['192.168.3.1']), new Map()),
    []
  );
});

test('collector scans activated routers concurrently', async () => {
  const routers = [
    { ipAddress: '192.168.2.1' },
    { ipAddress: '192.168.3.1' }
  ];
  const started = [];
  let releaseScans;
  const scanGate = new Promise((resolve) => { releaseScans = resolve; });

  const scanning = scanRoutersConcurrently(routers, async (router) => {
    started.push(router.ipAddress);
    await scanGate;
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(started, ['192.168.2.1', '192.168.3.1']);
  releaseScans();
  await scanning;
});

test('collector schedules the next cycle relative to the previous cycle start', () => {
  assert.equal(getNextCycleDelayMs(3000, 1000, 2500), 1500);
  assert.equal(getNextCycleDelayMs(3000, 1000, 5000), 0);
});

test('collector joins live router devices to DHCP MACs without exposing raw MAC addresses', () => {
  const leases = parseDhcpRows([
    ['Host', 'MAC Address', 'IP Address', 'Effective Time'],
    ['RAI', '02-00-00-00-00-01', '192.168.2.102', '01:59:00'],
    ['Old phone', '02-00-00-00-00-02', '192.168.2.101', '01:10:00']
  ]);
  const devices = parseConnectedRows([
    ['Device', 'Rate', 'Upstream', 'Downstream'],
    ['RAI', '192.168.2.102', 'Wireless', '583 B/s']
  ], leases, 'a-secure-collector-secret-that-is-long-enough');

  assert.equal(devices.length, 1);
  assert.equal(devices[0].deviceName, 'RAI');
  assert.equal(devices[0].ipAddress, '192.168.2.102');
  assert.equal(devices[0].deviceSuffix, '0001');
  assert.match(devices[0].deviceId, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(devices).includes('020000000001'), false);
  assert.equal(JSON.stringify(devices).includes('02-00-00-00-00-01'), false);
});

test('collector ignores stale DHCP leases and invalid client addresses', () => {
  const leases = parseDhcpRows([
    ['RAI', '02-00-00-00-00-01', '192.168.2.102', '01:59:00'],
    ['invalid', '02-00-00-00-00-02', '192.168.2.999', '01:00:00']
  ]);
  const devices = parseConnectedRows([
    ['Old phone', '192.168.2.101', 'Wireless'],
    ['Invalid client', '192.168.2.999', 'Wireless']
  ], leases, 'a-secure-collector-secret-that-is-long-enough');

  assert.equal(devices.length, 0);
  assert.equal(validIpv4('192.168.2.102'), true);
  assert.equal(validIpv4('192.168.2.999'), false);
});
