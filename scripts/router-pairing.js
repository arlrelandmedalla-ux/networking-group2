const http = require('node:http');
const os = require('node:os');

const ipv4Pattern = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function ipv4Number(address) {
  if (!ipv4Pattern.test(address)) return null;
  const octets = address.split('.').map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return (((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0);
}

function findInterfaceForRouter(routerIp, interfaces = os.networkInterfaces()) {
  const routerAddress = ipv4Number(routerIp);
  if (routerAddress === null) return null;

  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      if (address.internal || (address.family !== 'IPv4' && address.family !== 4)) continue;
      const localAddress = ipv4Number(address.address);
      const mask = ipv4Number(address.netmask);
      if (localAddress === null || mask === null) continue;
      if ((localAddress & mask) >>> 0 === (routerAddress & mask) >>> 0) {
        return { name, address: address.address };
      }
    }
  }
  return null;
}

function normalizeRemoteIpv4(address) {
  const normalized = String(address || '').replace(/^::ffff:/i, '');
  return ipv4Number(normalized) === null ? null : normalized;
}

function htmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function sendPage(response, status, title, message) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(title)}</title><body><main><h1>${htmlEscape(title)}</h1><p>${htmlEscape(message)}</p></main></body></html>`);
}

function createPairingServer({ routerIp, areaName, getSnapshot, pairDevice, allowedOrigin }) {
  const allowedOrigins = new Set(Array.isArray(allowedOrigin) ? allowedOrigin : [allowedOrigin]);

  function corsHeaders(origin) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true',
      'Cache-Control': 'no-store',
      Vary: 'Origin'
    };
  }

  function sendJson(response, status, value, headers) {
    response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(value));
  }

  async function pairCurrentDevice(token, request) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(token)) {
      return {
        status: 400,
        title: 'Invalid QR code',
        message: 'Return to the visitor page and try pairing again.',
        body: { error: 'Invalid QR code. Return to the visitor page and try again.' }
      };
    }

    const snapshot = getSnapshot();
    if (!snapshot || Date.now() - snapshot.observedAt > 60000) {
      return {
        status: 503,
        title: 'Router data is not fresh',
        message: 'Keep the local collector running and try again in a few seconds.',
        body: { error: 'Router data is not fresh. Keep the collector running and try again.' }
      };
    }

    const clientIp = normalizeRemoteIpv4(request.socket.remoteAddress);
    const devices = clientIp
      ? snapshot.devices.filter((device) => device.ipAddress === clientIp)
      : [];
    if (devices.length !== 1) {
      const message = 'The router has not reported this phone yet. Return to the visitor QR page and keep it open; the Pair button will appear automatically after a fresh scan detects it.';
      return {
        status: 409,
        title: 'Phone not detected',
        message,
        body: { error: message }
      };
    }

    try {
      await pairDevice({ token, routerIp, deviceId: devices[0].deviceId });
      return {
        status: 200,
        title: 'Phone paired',
        message: `This phone is now linked to ${areaName}. Return to the visitor QR page; tracking will continue while the collector is running.`,
        body: { ok: true, areaName, deviceId: devices[0].deviceId }
      };
    } catch (error) {
      const status = error.status === 404 || error.status === 410
        ? 400
        : error.status === 409
          ? 409
          : 502;
      const message = error.message || 'Return to the visitor QR page and try again.';
      return {
        status,
        title: 'Could not pair this phone',
        message,
        body: { error: message }
      };
    }
  }

  return http.createServer(async (request, response) => {
    const requestUrl = new URL(request.url || '/', 'http://localhost');
    const origin = request.headers.origin;
    const corsPath = requestUrl.pathname === '/status'
      || requestUrl.pathname === '/pair';
    if (corsPath && request.method === 'OPTIONS') {
      if (!origin || !allowedOrigins.has(origin)) {
        return sendPage(response, 403, 'Not allowed', 'This endpoint only accepts requests from the configured visitor site.');
      }
      response.writeHead(204, corsHeaders(origin));
      return response.end();
    }

    if (requestUrl.pathname === '/status') {
      if (!origin || !allowedOrigins.has(origin)) {
        return sendPage(response, 403, 'Not allowed', 'This endpoint only accepts checks from the configured visitor site.');
      }
      if (request.method !== 'GET') {
        response.writeHead(405, { ...corsHeaders(origin), Allow: 'GET, OPTIONS' });
        return response.end();
      }

      const snapshot = getSnapshot();
      const snapshotFresh = Boolean(snapshot
        && Number.isFinite(snapshot.observedAt)
        && Date.now() - snapshot.observedAt <= 60000);
      const clientIp = normalizeRemoteIpv4(request.socket.remoteAddress);
      const matchingDevices = snapshotFresh && clientIp && Array.isArray(snapshot.devices)
        ? snapshot.devices.filter((device) => device.ipAddress === clientIp)
        : [];
      const deviceDetected = matchingDevices.length === 1;
      return sendJson(response, 200, {
        areaName,
        snapshotFresh,
        deviceDetected,
        deviceId: deviceDetected ? matchingDevices[0].deviceId : null
      }, corsHeaders(origin));
    }

    if (requestUrl.pathname === '/pair' && request.method === 'POST') {
      if (!origin || !allowedOrigins.has(origin)) {
        return sendPage(response, 403, 'Not allowed', 'This endpoint only accepts pairing requests from the configured visitor site.');
      }
      const result = await pairCurrentDevice(requestUrl.searchParams.get('token') || '', request);
      return sendJson(response, result.status, result.body, corsHeaders(origin));
    }

    if (request.method !== 'GET' || requestUrl.pathname !== '/pair') {
      return sendPage(response, 404, 'Not found', 'This local endpoint is only for pairing a visitor device.');
    }

    const token = requestUrl.searchParams.get('token') || '';
    const result = await pairCurrentDevice(token, request);
    return sendPage(response, result.status, result.title, result.message);
  });
}

function createAdminOpenServer({ allowedOrigin, openRouterAdmin }) {
  const allowedOrigins = new Set(Array.isArray(allowedOrigin) ? allowedOrigin : [allowedOrigin]);

  function corsHeaders(origin) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true',
      'Cache-Control': 'no-store',
      Vary: 'Origin'
    };
  }

  function sendJson(response, status, value, headers) {
    response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(value));
  }

  return http.createServer((request, response) => {
    const requestUrl = new URL(request.url || '/', 'http://localhost');
    if (requestUrl.pathname !== '/open-admin') {
      return sendPage(response, 404, 'Not found', 'This local endpoint only opens configured router windows.');
    }

    const origin = request.headers.origin;
    if (request.method === 'OPTIONS') {
      if (!origin || !allowedOrigins.has(origin)) {
        return sendPage(response, 403, 'Not allowed', 'This endpoint only accepts requests from the configured admin site.');
      }
      response.writeHead(204, corsHeaders(origin));
      return response.end();
    }
    if (!origin || !allowedOrigins.has(origin)) {
      return sendPage(response, 403, 'Not allowed', 'This endpoint only accepts requests from the configured admin site.');
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { ...corsHeaders(origin), Allow: 'POST, OPTIONS' });
      return response.end();
    }

    const routerIp = requestUrl.searchParams.get('routerIp');
    if (ipv4Number(routerIp) === null) {
      return sendJson(response, 400, { error: 'A valid router IP is required.' }, corsHeaders(origin));
    }

    let opening;
    try {
      opening = openRouterAdmin(routerIp);
    } catch (error) {
      return sendJson(response, 503, {
        error: error.message || 'The collector could not open its router window.'
      }, corsHeaders(origin));
    }
    Promise.resolve(opening).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Could not open collector Chrome window for ${routerIp}: ${message}`);
    });
    return sendJson(response, 202, { ok: true, opening: true }, corsHeaders(origin));
  });
}

module.exports = {
  createAdminOpenServer,
  createPairingServer,
  findInterfaceForRouter,
  normalizeRemoteIpv4
};
