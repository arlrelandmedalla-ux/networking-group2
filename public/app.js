const $ = (selector) => document.querySelector(selector);
const visitorSessionStore = window.VisitorSessionStore.createVisitorSessionStore();
const visitorClientIdKey = 'qr-area-tracker.client-id';
let visitorClientId = '';
let visitorClientIdError = '';
let visitorEmail = '';
let visitorToken = '';
let visitorRegistration = null;
let pairedDeviceIds = new Set();
let dailyExpiryTimer;
let visitorHeartbeatTimer;
let pairingLinksTimer;
let pairingDetectionTimer;
let visitorHeartbeatInFlight = false;
let pairingLinksInFlight = false;
let pairingDetectionInFlight = false;
let pairingActionInFlight = false;
let pairingActionVersion = 0;
let pairingLinks = [];
let configuredRouterNames = [];
let emailCheckInProgress = false;
let qrScanner;
let scannerLibraryPromise;
let scannerStarted = false;
let scannerStarting = false;
let scannerStopping = false;
let scannerShouldRun = false;
let scanInProgress = false;
const MAX_VISIBLE_COLLECTOR_DEVICES = 3;
let showAllCollectorDevices = false;
let knownCollectorDeviceIds = new Set();
let latestCollectorDevicesResult;
let trackingRefreshInFlight;
let sessionClaimedToday = false;
let generatedQrExpiryTimer;

try {
  visitorClientId = localStorage.getItem(visitorClientIdKey) || '';
  if (!/^[a-f0-9]{64}$/.test(visitorClientId)) {
    const bytes = new Uint8Array(32);
    window.crypto.getRandomValues(bytes);
    visitorClientId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(visitorClientIdKey, visitorClientId);
  }
} catch (error) {
  visitorClientId = '';
  visitorClientIdError = error.message;
}

function visitorClientIdMessage() {
  return `Could not remember this browser for today: ${visitorClientIdError || 'site storage is unavailable'}. Enable site storage and retry.`;
}

async function api(url, options = {}) {
  const response = await fetch(url, { cache: 'no-store', headers: { 'Content-Type': 'application/json' }, ...options });
  if (response.status !== 204 && !response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('The server returned a web page instead of an API response. Refresh the page and try again.');
  }
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) {
    const error = new Error(data?.error || 'Request failed.');
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}

function saveVisitorSession(registration = visitorRegistration, name = $('#name').value) {
  const session = {
    email: visitorEmail,
    name,
    pairedDeviceIds: [...pairedDeviceIds],
    registration: registration ? {
      id: registration.id,
      token: registration.token,
      expiresAt: registration.expiresAt,
      date: registration.date
    } : null
  };
  try {
    visitorSessionStore.write(session);
    return '';
  } catch (error) {
    return `Could not preserve your visitor session in this tab: ${error.message}`;
  }
}

function clearVisitorSession() {
  pairedDeviceIds = new Set();
  visitorRegistration = null;
  try {
    visitorSessionStore.clear();
    return '';
  } catch (error) {
    return `Could not clear this tab's saved visitor session: ${error.message}`;
  }
}

function showVisitorWelcome() {
  $('#welcome-screen').classList.remove('hidden');
  $('#welcome-card').classList.add('hidden');
}

function showVisitorLogin() {
  $('#welcome-screen').classList.add('hidden');
  $('#welcome-card').classList.remove('hidden');
  $('#email').focus();
}

function restoreVisitorSession() {
  let savedSession;
  try {
    savedSession = visitorSessionStore.read();
    if (!savedSession) return;
  } catch (error) {
    const clearError = clearVisitorSession();
    showVisitorLogin();
    $('#email-message').textContent = `Could not restore your visitor session: ${error.message}${clearError ? ` ${clearError}` : ''}`;
    return;
  }

  const registration = savedSession?.registration;
  const savedPairingIds = savedSession?.pairedDeviceIds;
  const validSession = savedSession
    && typeof savedSession.email === 'string'
    && typeof savedSession.name === 'string'
    && (savedPairingIds === undefined || (
      Array.isArray(savedPairingIds)
      && savedPairingIds.every((deviceId) => typeof deviceId === 'string' && /^[a-f0-9]{64}$/.test(deviceId))
    ))
    && (registration === null || (
      registration
      && (typeof registration.id === 'string' || typeof registration.id === 'number')
      && typeof registration.token === 'string'
      && /^[A-Za-z0-9_-]{32}$/.test(registration.token)
      && typeof registration.expiresAt === 'string'
      && Number.isFinite(Date.parse(registration.expiresAt))
      && (registration.date === undefined || /^\d{4}-\d{2}-\d{2}$/.test(registration.date))
    ));
  if (!validSession) {
    const clearError = clearVisitorSession();
    showVisitorLogin();
    $('#email-message').textContent = `The saved visitor session is invalid.${clearError ? ` ${clearError}` : ''}`;
    return;
  }

  visitorEmail = savedSession.email;
  pairedDeviceIds = new Set(savedPairingIds || []);
  visitorRegistration = registration;
  $('#email').value = visitorEmail;
  $('#welcome-screen').classList.add('hidden');
  $('#welcome-card').classList.add('hidden');
  $('#registration-card').classList.remove('hidden');
  if (!registration) {
    $('#register-form').classList.remove('hidden');
    $('#qr-result').classList.add('hidden');
    $('#name').value = savedSession.name;
    return;
  }

  if (Date.parse(registration.expiresAt) <= Date.now()) {
    expireDailyQr();
    return;
  }

  showQrResult({
    ...registration,
    name: savedSession.name
  });
}

function stopVisitorHeartbeat() {
  clearInterval(visitorHeartbeatTimer);
  visitorHeartbeatTimer = undefined;
}

async function sendVisitorHeartbeat() {
  const token = visitorToken;
  if (!token || visitorHeartbeatInFlight) return;
  if (!visitorClientId) {
    $('#user-message').textContent = visitorClientIdMessage();
    return;
  }
  visitorHeartbeatInFlight = true;
  try {
    await api('/api/visitor/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ token, clientId: visitorClientId })
    });
    if (visitorToken === token && $('#user-message').textContent === 'Could not update your network location. Check your connection.') {
      $('#user-message').textContent = '';
    }
  } catch (error) {
    if (error.status === 404 || error.status === 410) {
      expireDailyQr(error.message);
    } else if (error.code === 'VISITOR_SESSION_ACTIVE') {
      rejectVisitorSession(error.message);
    } else if (error.status === 409) {
      $('#user-message').textContent = error.message;
    } else {
      $('#user-message').textContent = 'Could not update your network location. Check your connection.';
    }
  } finally {
    visitorHeartbeatInFlight = false;
  }
}

function startVisitorHeartbeat(token) {
  stopVisitorHeartbeat();
  visitorToken = token;
  sendVisitorHeartbeat();
  visitorHeartbeatTimer = setInterval(sendVisitorHeartbeat, 20000);
}

$('#email-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (emailCheckInProgress) return;

  emailCheckInProgress = true;
  const form = event.currentTarget;
  const continueButton = form.querySelector('button[type="submit"]');
  const continueLabel = continueButton.textContent;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  const loadingMessageTimer = setTimeout(() => {
    $('#email-message').textContent = 'Still checking your email. Please keep this page open.';
  }, 4000);
  continueButton.disabled = true;
  continueButton.textContent = 'Checking...';
  form.setAttribute('aria-busy', 'true');
  $('#email-message').textContent = 'Checking your email...';

  clearTimeout(dailyExpiryTimer);
  stopVisitorHeartbeat();
  visitorToken = '';
  const email = $('#email').value.trim().toLowerCase();
  try {
    const result = await api('/api/access', {
      method: 'POST',
      body: JSON.stringify({ email, clientId: visitorClientId }),
      signal: controller.signal
    });
    visitorEmail = email;
    $('#email-message').textContent = '';
    if (result.requiresPassword) {
      clearVisitorSession();
      visitorEmail = '';
      $('#portal-context').innerHTML = '<span class="status-pulse"></span> STAFF ACCESS PORTAL';
      document.title = 'GatePass | Admin Login';
      $('#user-view').classList.add('hidden');
      $('#admin-view').classList.remove('hidden');
      $('#admin-email').value = email;
      $('#password').focus();
    } else {
      const sessionError = saveVisitorSession(null, '');
      $('#welcome-card').classList.add('hidden');
      $('#registration-card').classList.remove('hidden');
      $('#user-message').textContent = sessionError;
      $('#register-form').classList.remove('hidden');
      $('#qr-result').classList.add('hidden');
      if (result.registration) {
        showQrResult(result.registration);
      } else {
        $('#name').focus();
      }
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      $('#email-message').textContent = 'This is taking too long. Check your connection and tap Continue to try again.';
    } else if (error instanceof TypeError) {
      $('#email-message').textContent = 'Could not connect to the server. Check your connection and tap Continue to try again.';
    } else {
      $('#email-message').textContent = error.message;
    }
  } finally {
    clearTimeout(timeout);
    clearTimeout(loadingMessageTimer);
    emailCheckInProgress = false;
    continueButton.disabled = false;
    continueButton.textContent = continueLabel;
    form.removeAttribute('aria-busy');
  }
});

for (const emailInput of [$('#email'), $('#admin-qr-email')]) {
  emailInput.addEventListener('input', () => {
    const cursorPosition = emailInput.selectionStart;
    emailInput.value = emailInput.value.toLowerCase();
    if (cursorPosition !== null) emailInput.setSelectionRange(cursorPosition, cursorPosition);
  });
}

$('#welcome-next').addEventListener('click', () => {
  $('#email-message').textContent = '';
  showVisitorLogin();
});
$('#welcome-back').addEventListener('click', () => {
  $('#email-message').textContent = '';
  showVisitorWelcome();
});

$('#toggle-password').addEventListener('click', () => {
  const password = $('#password');
  const visible = password.type === 'password';
  password.type = visible ? 'text' : 'password';
  $('#toggle-password').setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
  $('#toggle-password').setAttribute('aria-pressed', String(visible));
  $('.eye-slash').classList.toggle('hidden', !visible);
});

$('#register-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const result = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({ name: $('#name').value, email: visitorEmail, clientId: visitorClientId })
    });
    showQrResult(result);
  } catch (error) {
    if (error.code === 'VISITOR_SESSION_ACTIVE') rejectVisitorSession(error.message);
    else $('#user-message').textContent = error.message;
  }
});

$('#name').addEventListener('input', () => {
  if (visitorEmail && !visitorToken) {
    $('#user-message').textContent = saveVisitorSession(null, $('#name').value);
  }
});

function showQrResult(registration) {
  visitorRegistration = {
    id: registration.id,
    token: registration.token,
    expiresAt: registration.expiresAt,
    date: registration.date
  };
  $('#name').value = registration.name;
  const qrUrl = `/api/qr/${encodeURIComponent(registration.token)}.png`;
  const qrImage = registration.qrImageData || qrUrl;
  $('#qr-image').src = qrImage;
  const safeName = registration.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'visitor';
  const downloadUrl = `/api/qr/${encodeURIComponent(registration.token)}.png?download=1`;
  $('#download-qr').href = downloadUrl;
  $('#download-qr').download = `gatepass-${registration.date || 'daily'}-id-${registration.id}-${safeName}.png`;
  $('#qr-caption').textContent = `${registration.name} · ID ${registration.id}${registration.date ? ` · ${registration.date}` : ''} · Valid until midnight`;
  $('#register-form').classList.add('hidden');
  $('#qr-result').classList.remove('hidden');
  $('#user-message').textContent = '';
  $('#user-message').textContent = saveVisitorSession(registration, registration.name);
  startDailyExpiry(registration.expiresAt);
  startVisitorHeartbeat(registration.token);
  startPairingLinksRefresh(registration.token);
}

async function loadPairingLinks(token, userInitiated = false) {
  if (pairingLinksInFlight) return;
  pairingLinksInFlight = true;
  const actionVersion = pairingActionVersion;
  const section = $('#pairing-section');
  const linksContainer = $('#pairing-links');
  const message = $('#pairing-message');
  if (userInitiated) {
    section.classList.remove('hidden');
    message.textContent = 'Checking this phone against the connected routers...';
  }
  try {
    if (!visitorClientId) {
      message.textContent = visitorClientIdMessage();
      section.classList.remove('hidden');
      return;
    }
    const result = await api('/api/visitor/pairing-links', {
      method: 'POST',
      body: JSON.stringify({ token, clientId: visitorClientId })
    });
    if (visitorToken !== token) return;
    linksContainer.replaceChildren();
    message.textContent = '';
    if (!result.enabled) {
      pairingLinks = [];
      configuredRouterNames = [];
      sessionClaimedToday = false;
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');
    pairingLinks = result.links;
    configuredRouterNames = Array.isArray(result.areas)
      ? result.areas.filter((areaName) => typeof areaName === 'string')
      : [];
    if (actionVersion === pairingActionVersion && !pairingActionInFlight) {
      sessionClaimedToday = result.sessionClaimedToday === true;
      if (Array.isArray(result.pairedDeviceIds)) {
        pairedDeviceIds = new Set(result.pairedDeviceIds.filter((deviceId) => (
          typeof deviceId === 'string' && /^[a-f0-9]{64}$/.test(deviceId)
        )));
        saveVisitorSession();
      }
    }
    if (!pairingLinks.length) {
      linksContainer.replaceChildren();
      message.textContent = `Phone pairing is not ready yet. Start the local router collector. ${routerConnectionMessage()}`;
      return;
    }
    await updateCurrentPairingLink(token, userInitiated);
  } catch (error) {
    if (visitorToken !== token) return;
    if (error.code === 'VISITOR_SESSION_ACTIVE') {
      rejectVisitorSession(error.message);
      return;
    }
    pairingLinks = [];
    linksContainer.replaceChildren();
    section.classList.remove('hidden');
    message.textContent = `Could not load phone-pairing options: ${error.message}`;
  } finally {
    pairingLinksInFlight = false;
  }
}

function routerConnectionMessage() {
  const routerNames = configuredRouterNames.length
    ? `${configuredRouterNames.slice(0, -1).join(', ')}${configuredRouterNames.length > 1 ? ' or ' : ''}${configuredRouterNames[configuredRouterNames.length - 1]} Wi-Fi`
    : 'a Wi-Fi configured by the admin';
  return `Connect this phone to ${routerNames}, then return to this page. Tracking starts after the router detects it.`;
}

async function updateCurrentPairingLink(token, userInitiated = false) {
  if (pairingDetectionInFlight || pairingActionInFlight || visitorToken !== token || !pairingLinks.length) return;
  pairingDetectionInFlight = true;
  const linksContainer = $('#pairing-links');
  const message = $('#pairing-message');
  if (userInitiated) message.textContent = 'Checking access to the local router...';
  try {
    const checks = await Promise.all(pairingLinks.map(async (item) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), userInitiated ? 30000 : 15000);
      try {
        const response = await fetch(`${item.pairingUrl}/status`, {
          cache: 'no-store',
          credentials: 'omit',
          signal: controller.signal
        });
        if (!response.ok) return null;
        const status = await response.json();
        return status.areaName === item.areaName ? {
          ...item,
          snapshotFresh: status.snapshotFresh === true,
          deviceDetected: status.deviceDetected === true,
          deviceId: typeof status.deviceId === 'string' && /^[a-f0-9]{64}$/.test(status.deviceId)
            ? status.deviceId
            : null
        } : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timeout);
      }
    }));
    if (visitorToken !== token) return;
    const action = window.VisitorPairing.getPairingAction(
      checks,
      pairedDeviceIds,
      sessionClaimedToday
    );
    const currentLink = action.link
      || checks.find((item) => item?.snapshotFresh)
      || checks.find(Boolean);
    linksContainer.replaceChildren();
    if (!currentLink) {
      message.textContent = 'Could not reach the local pairing service. In Chrome, update the browser and allow Local network access for networking-g2.vercel.app in site settings. Make sure the phone and collector laptop can communicate on the router Wi-Fi, then retry.';
      const retryButton = document.createElement('button');
      retryButton.className = 'secondary pairing-link';
      retryButton.type = 'button';
      retryButton.textContent = 'Retry connection';
      retryButton.addEventListener('click', () => updateCurrentPairingLink(token, true));
      linksContainer.append(retryButton);
      return;
    }
    if (action.type === 'waiting' || !currentLink.deviceDetected || !currentLink.deviceId) {
      message.textContent = currentLink.snapshotFresh
        ? `Connected to ${currentLink.areaName}. Waiting for the router scan to detect this phone; this page checks again automatically.`
        : `Connected to ${currentLink.areaName}, but the collector's router data is not fresh yet. This page checks again automatically.`;
      return;
    }
    if (action.type === 'paired') {
      message.textContent = `This device is paired on ${currentLink.areaName}. It will be linked automatically when another router detects it.`;
      return;
    }
    if (action.type === 'auto-pair') {
      await pairCurrentDevice(token, currentLink, true);
      return;
    }
  } finally {
    pairingDetectionInFlight = false;
  }
}

async function pairCurrentDevice(token, currentLink, automatic = false) {
  if (pairingActionInFlight || visitorToken !== token) return;
  if (!visitorClientId) {
    $('#pairing-message').textContent = visitorClientIdMessage();
    return;
  }
  pairingActionInFlight = true;
  const linksContainer = $('#pairing-links');
  const message = $('#pairing-message');
  linksContainer.replaceChildren();
  message.textContent = automatic
    ? `Automatically connecting this device on ${currentLink.areaName}...`
    : `Pairing this device on ${currentLink.areaName}...`;
  let pairedSuccessfully = false;
  try {
    const result = await api('/api/visitor/pair', {
      method: 'POST',
      body: JSON.stringify({
        token,
        clientId: visitorClientId,
        deviceId: currentLink.deviceId,
        routerIp: currentLink.routerIp
      })
    });
    if (visitorToken !== token) return;
    if (result.areaName !== currentLink.areaName || result.deviceId !== currentLink.deviceId) {
      throw new Error('The router device changed during pairing. Keep this page open while it detects the phone again.');
    }
    if (!sessionClaimedToday) pairedDeviceIds = new Set([result.deviceId]);
    else pairedDeviceIds.add(result.deviceId);
    sessionClaimedToday = true;
    pairingActionVersion += 1;
    const sessionError = saveVisitorSession(visitorRegistration, $('#name').value);
    message.textContent = automatic
      ? `Automatically connected on ${currentLink.areaName}.${sessionError ? ` ${sessionError}` : ''}`
      : `Paired on ${currentLink.areaName}. New routers will be linked automatically while this QR page is open.${sessionError ? ` ${sessionError}` : ''}`;
    pairedSuccessfully = true;
  } catch (error) {
    if (visitorToken === token) {
      if (error.code === 'VISITOR_SESSION_ACTIVE') {
        rejectVisitorSession(error.message);
        return;
      }
      const action = automatic ? 'Could not automatically pair' : 'Could not pair';
      message.textContent = `${action} on ${currentLink.areaName}: ${error.message}`;
    }
  } finally {
    pairingActionInFlight = false;
    if (pairedSuccessfully && visitorToken === token) updateCurrentPairingLink(token);
  }
}

function startPairingLinksRefresh(token) {
  clearInterval(pairingLinksTimer);
  clearInterval(pairingDetectionTimer);
  pairingLinks = [];
  loadPairingLinks(token);
  pairingLinksTimer = setInterval(() => loadPairingLinks(token), 10000);
  pairingDetectionTimer = setInterval(() => updateCurrentPairingLink(token), 5000);
}

function refreshPairingOnResume() {
  if (document.visibilityState === 'visible' && visitorToken) {
    loadPairingLinks(visitorToken);
  }
}

$('#check-pairing').addEventListener('click', () => {
  if (visitorToken) loadPairingLinks(visitorToken, true);
});
document.addEventListener('visibilitychange', refreshPairingOnResume);
window.addEventListener('focus', refreshPairingOnResume);
window.addEventListener('online', refreshPairingOnResume);

function clearQrDisplay() {
  clearInterval(pairingLinksTimer);
  clearInterval(pairingDetectionTimer);
  pairingLinksTimer = undefined;
  pairingDetectionTimer = undefined;
  pairingLinks = [];
  sessionClaimedToday = false;
  $('#qr-image').removeAttribute('src');
  $('#download-qr').href = '#';
  $('#download-qr').removeAttribute('download');
  $('#qr-caption').textContent = '';
}

function rejectVisitorSession(message) {
  clearTimeout(dailyExpiryTimer);
  stopVisitorHeartbeat();
  visitorToken = '';
  const clearError = clearVisitorSession();
  clearQrDisplay();
  $('#registration-card').classList.add('hidden');
  showVisitorLogin();
  $('#email').value = visitorEmail || $('#email').value;
  $('#name').value = '';
  $('#email-message').textContent = `${message}${clearError ? ` ${clearError}` : ''}`;
  visitorEmail = '';
}

function expireDailyQr(message = 'Your QR code expired at midnight. Re-enter your email to generate today’s QR code.') {
  clearTimeout(dailyExpiryTimer);
  stopVisitorHeartbeat();
  visitorToken = '';
  const clearError = clearVisitorSession();
  clearQrDisplay();
  $('#registration-card').classList.add('hidden');
  showVisitorLogin();
  $('#email').value = visitorEmail;
  $('#name').value = '';
  $('#email-message').textContent = `${message}${clearError ? ` ${clearError}` : ''}`;
}

function startDailyExpiry(expiresAt) {
  clearTimeout(dailyExpiryTimer);
  const expiryTime = Date.parse(expiresAt);
  if (Number.isFinite(expiryTime)) {
    dailyExpiryTimer = setTimeout(expireDailyQr, Math.max(0, expiryTime - Date.now()));
  }
}

$('#done-button').addEventListener('click', () => {
  clearTimeout(dailyExpiryTimer);
  stopVisitorHeartbeat();
  visitorToken = '';
  visitorEmail = '';
  const clearError = clearVisitorSession();
  clearQrDisplay();
  $('#registration-card').classList.add('hidden');
  if (clearError) {
    showVisitorLogin();
    $('#email-message').textContent = clearError;
  } else {
    showVisitorWelcome();
  }
  $('#email').value = '';
  $('#name').value = '';
});

const routerDraftKey = 'qr-area-tracker.router-draft';
const defaultRouterMappings = [
  { ipAddress: '192.168.2.1', areaName: 'Area 1' },
  { ipAddress: '192.168.3.1', areaName: 'Area 2' }
];
function saveRouterDraft() {
  const drafts = [...document.querySelectorAll('.router-row')].map((row) => ({
    ipAddress: row.querySelector('.router-ip').value,
    areaName: row.querySelector('.area-name').value
  }));
  try {
    localStorage.setItem(routerDraftKey, JSON.stringify(drafts));
  } catch (error) {
    $('#router-message').textContent = `Could not save this unfinished mapping in this browser: ${error.message}`;
  }
}
function addRouterRow(draft = {}) {
  const row = document.createElement('div'); row.className = 'router-row';
  row.innerHTML = '<input class="router-ip" placeholder="192.168.2.1" aria-label="Router LAN IP address" required><input class="area-name" placeholder="Area name" aria-label="Area name" required><button class="remove-row" type="button" aria-label="Remove row">×</button>';
  row.querySelector('.router-ip').value = draft.ipAddress || '';
  row.querySelector('.area-name').value = draft.areaName || '';
  $('#router-inputs').append(row);
}
try {
  const savedRouterDraft = localStorage.getItem(routerDraftKey);
  if (savedRouterDraft) {
    const drafts = JSON.parse(savedRouterDraft);
    if (!Array.isArray(drafts) || drafts.some((draft) => !draft || typeof draft.ipAddress !== 'string' || typeof draft.areaName !== 'string')) {
      throw new Error('Saved router mapping draft has an invalid format.');
    }
    $('#router-inputs').innerHTML = '';
    if (drafts.length) drafts.forEach(addRouterRow);
    else addRouterRow();
  }
} catch (error) {
  $('#router-message').textContent = `Could not restore the unfinished mapping from this browser: ${error.message}`;
}
$('#add-router-row').addEventListener('click', addRouterRow);
$('#router-inputs').addEventListener('input', saveRouterDraft);
$('#router-inputs').addEventListener('click', (event) => {
  if (event.target.classList.contains('remove-row')) {
    event.target.closest('.router-row').remove();
    saveRouterDraft();
  }
});

async function loadRouters() {
  const routers = await api('/api/admin/routers');
  $('#router-list').replaceChildren();
  if (!routers.length) {
    const hasDraft = [...document.querySelectorAll('.router-row')].some((row) => (
      row.querySelector('.router-ip').value.trim() || row.querySelector('.area-name').value.trim()
    ));
    if (!hasDraft) {
      $('#router-inputs').replaceChildren();
      defaultRouterMappings.forEach(addRouterRow);
      saveRouterDraft();
    }
    $('#router-message').textContent = 'No router mappings are saved. Confirm these IP addresses and click Save mappings to restore them.';
  } else if ($('#router-message').textContent.startsWith('No router mappings are saved.')) {
    $('#router-message').textContent = '';
  }
  routers.forEach((router) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    const strong = document.createElement('strong');
    const routerLink = document.createElement('a');
    routerLink.className = 'router-admin-link';
    routerLink.href = `http://${router.ipAddress}/`;
    routerLink.textContent = router.ipAddress;
    routerLink.title = 'Open this router in the collector-managed Chrome window';
    routerLink.addEventListener('click', async (event) => {
      event.preventDefault();
      if (routerLink.getAttribute('aria-busy') === 'true') return;
      const message = $('#router-message');
      routerLink.setAttribute('aria-busy', 'true');
      message.textContent = `Opening Chrome window for ${router.areaName}...`;
      try {
        await window.RouterAdmin.openRouterAdminWindow(router.ipAddress, router.pairingUrl);
        message.textContent = `Collector is opening Chrome for ${router.areaName}. Requesting a fresh scan...`;
        api('/api/admin/collector/refresh', {
          method: 'POST',
          body: JSON.stringify({ routerIp: router.ipAddress })
        }).then(() => {
          message.textContent = `Collector accepted the Chrome request for ${router.areaName}. Sign in there if asked; scans continue while the window is open. Closing it stops scans for this router until you click its IP again.`;
        }).catch((error) => {
          message.textContent = `Collector accepted the Chrome request for ${router.areaName}, but the fresh scan request failed: ${error.message}`;
        });
      } catch (error) {
        message.textContent = `Could not open the collector Chrome window for ${router.areaName}: ${error.message}`;
      } finally {
        routerLink.removeAttribute('aria-busy');
      }
    });
    strong.append(routerLink);
    label.append(strong, document.createTextNode(` = ${router.areaName}`));
    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.dataset.id = router.id;
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', async () => {
      await api(`/api/admin/routers/${router.id}`, { method: 'DELETE' });
      loadRouters();
    });
    item.append(label, removeButton);
    $('#router-list').append(item);
  });
}
function renderCollectorDevices(result) {
  const message = $('#collector-message');
  const devices = $('#collector-devices');
  latestCollectorDevicesResult = result;
  devices.innerHTML = '';
  message.classList.remove('collector-online');

  if (!result.enabled) {
    message.textContent = 'Router collector is not enabled. Configure ROUTER_COLLECTOR_SECRET on the server and laptop.';
  } else if (!result.collectorOnline) {
    const lastSeen = result.lastCollectorSeenAt
      ? ` Last contact: ${formatTime(result.lastCollectorSeenAt)}.`
      : '';
    message.textContent = `Collector is offline or has not checked in recently. The Windows startup task runs it automatically at sign-in; keep the laptop awake and connected to both router networks. If the task is not installed yet, run "npm run collector:install-startup" once. Opening router admin pages alone does not send device data.${lastSeen}`;
  } else {
    message.classList.add('collector-online');
    message.textContent = `Collector is online. Devices update automatically from router snapshots.${result.lastCollectorSeenAt ? ` Last check-in: ${formatTime(result.lastCollectorSeenAt)}.` : ''}`;
  }

  const previousDeviceIds = knownCollectorDeviceIds;
  const sortedDevices = [...result.devices].sort((a, b) => {
    const aIsNew = !previousDeviceIds.has(a.deviceId);
    const bIsNew = !previousDeviceIds.has(b.deviceId);
    if (aIsNew !== bIsNew) return Number(bIsNew) - Number(aIsNew);
    const observedDifference = timestampMilliseconds(b.observedAt) - timestampMilliseconds(a.observedAt);
    return observedDifference || a.areaName.localeCompare(b.areaName) || a.deviceName.localeCompare(b.deviceName);
  });
  knownCollectorDeviceIds = new Set(sortedDevices.map((device) => device.deviceId));
  if (sortedDevices.length <= MAX_VISIBLE_COLLECTOR_DEVICES) showAllCollectorDevices = false;

  const toggleButton = $('#toggle-collector-devices');
  toggleButton.classList.toggle('hidden', sortedDevices.length <= MAX_VISIBLE_COLLECTOR_DEVICES);
  toggleButton.textContent = showAllCollectorDevices ? 'Show less' : 'Show more';
  toggleButton.setAttribute('aria-expanded', String(showAllCollectorDevices));

  if (!sortedDevices.length) {
    devices.innerHTML = '<tr><td colspan="5" class="empty">No router devices detected yet.</td></tr>';
  }
  const visibleDevices = showAllCollectorDevices
    ? sortedDevices
    : sortedDevices.slice(0, MAX_VISIBLE_COLLECTOR_DEVICES);
  visibleDevices.forEach((device) => {
    const observedAt = timestampMilliseconds(device.observedAt);
    const isFresh = Number.isFinite(observedAt) && Date.now() - observedAt < 60000;
    const row = document.createElement('tr');
    row.innerHTML = `<td>${escapeHtml(device.areaName)}</td>
      <td>${escapeHtml(device.deviceName)} · …${escapeHtml(device.deviceSuffix)}</td>
      <td>${escapeHtml(device.ipAddress)}</td>
      <td>${escapeHtml(device.connectionType)}</td>
      <td>${formatTime(device.observedAt)}${isFresh ? '' : ' · stale'}</td>`;
    devices.append(row);
  });
}
function renderActiveUsers(users) {
  const body = $('#active-users');
  body.innerHTML = '';
  if (!users.length) body.innerHTML = '<tr><td colspan="7" class="empty">No active visits.</td></tr>';
  users.forEach((user) => {
    const row = document.createElement('tr');
    const isDisconnected = user.currentArea === 'Disconnected';
    const areaCell = `${escapeHtml(user.currentArea || 'Unmapped')}${isDisconnected ? '<small class="tracking-hint">If the phone moved to another router, pair it from its visitor QR page on that Wi-Fi.</small>' : ''}`;
    const ipCell = user.currentIp
      ? escapeHtml(user.currentIp)
      : '<span title="Pair this phone from its visitor QR page">Pair phone from QR page</span>';
    row.innerHTML = `<td>${user.id}</td><td>${escapeHtml(user.name)}</td><td>${escapeHtml(user.email || '—')}</td><td>${areaCell}</td><td>${ipCell}</td><td>${formatTime(user.timeIn)}</td><td>${formatTime(user.timeOut)}</td>`;
    body.append(row);
  });
  $('#last-updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
}
function escapeHtml(value) { const div = document.createElement('div'); div.textContent = value; return div.innerHTML; }
function refreshTracking() {
  if (trackingRefreshInFlight) return trackingRefreshInFlight;
  trackingRefreshInFlight = api('/api/admin/tracking')
    .then(({ activeUsers, collector }) => {
      renderActiveUsers(activeUsers);
      renderCollectorDevices(collector);
    })
    .catch((error) => {
      const message = $('#collector-message');
      message.classList.remove('collector-online');
      message.textContent = error.message;
      throw error;
    })
    .finally(() => {
      trackingRefreshInFlight = null;
    });
  return trackingRefreshInFlight;
}
function timestampMilliseconds(value) {
  if (typeof value !== 'string' || !value) return 0;
  const timestamp = Date.parse(value.replace(' ', 'T') + (value.includes('T') ? '' : 'Z'));
  return Number.isFinite(timestamp) ? timestamp : 0;
}
function formatTime(value) {
  if (!value) return '—';
  const timestamp = new Date(`${value.replace(' ', 'T')}Z`);
  return Number.isNaN(timestamp.getTime()) ? value : timestamp.toLocaleString();
}
function formatClock(value) {
  if (!value) return '—';
  const timestamp = new Date(`${value.replace(' ', 'T')}Z`);
  return Number.isNaN(timestamp.getTime())
    ? value
    : timestamp.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
}
function rowHtml(user) {
  const visitorId = `<span class="record-visitor-id">ID ${escapeHtml(String(user.id))}</span>${user.date ? `<span class="record-visit-date">${escapeHtml(user.date)}</span>` : ''}`;
  const timeOut = user.timeOut
    ? formatClock(user.timeOut)
    : '<span class="not-timed-out">Not timed out</span>';
  const area = user.email ? (user.currentArea || 'Unmapped') : 'No phone use';
  return `<td class="record-id-date">${visitorId}</td><td>${escapeHtml(user.name)}</td><td>${escapeHtml(user.email || '—')}</td><td>${escapeHtml(area)}</td><td>${formatClock(user.timeIn)}</td><td>${timeOut}</td><td><button class="delete-record" type="button" data-id="${user.visitId}" aria-label="Delete visit record ${user.id}" title="Delete record"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16m-10 0V4h4v3m4 0-.8 13H6.8L6 7m3 3v7m6-7v7"></path></svg></button></td>`;
}
let recordsDateFilter = 'all';
async function loadRecords(date) {
  recordsDateFilter = date;
  const records = await api(`/api/admin/records?date=${encodeURIComponent(date)}`);
  const body = $('#records-table');
  const emptyMessage = date === 'all' ? 'No records yet.' : 'No records for this date.';
  body.innerHTML = records.length ? records.map((user) => `<tr>${rowHtml(user)}</tr>`).join('') : `<tr><td colspan="7" class="empty">${emptyMessage}</td></tr>`;
}
$('#records-table').addEventListener('click', async (event) => {
  const button = event.target.closest('.delete-record');
  if (!button || !window.confirm('Delete this visit record? This cannot be undone.')) return;
  try {
    await api(`/api/admin/records/${encodeURIComponent(button.dataset.id)}`, { method: 'DELETE' });
    await loadRecords(recordsDateFilter);
    $('#records-message').textContent = 'Visit record deleted.';
  } catch (error) {
    $('#records-message').textContent = error.message;
  }
});
async function showDashboard() {
  clearTimeout(dailyExpiryTimer);
  stopVisitorHeartbeat();
  visitorToken = '';
  visitorEmail = '';
  clearVisitorSession();
  clearQrDisplay();
  $('#portal-context').innerHTML = '<span class="status-pulse"></span> ADMIN CONTROL CENTER';
  document.title = 'GatePass | Admin Dashboard';
  $('#user-view').classList.add('hidden');
  $('#admin-view').classList.remove('hidden');
  $('#admin-login-stage').classList.add('hidden');
  $('#dashboard').classList.remove('hidden');
  await loadRouters();
}

$('#toggle-collector-devices').addEventListener('click', () => {
  showAllCollectorDevices = !showAllCollectorDevices;
  if (latestCollectorDevicesResult) renderCollectorDevices(latestCollectorDevicesResult);
});

$('#login-form').addEventListener('submit', async (event) => { event.preventDefault(); try { await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ email: $('#admin-email').value, password: $('#password').value }) }); $('#login-message').textContent = ''; showDashboard(); } catch (error) { $('#login-message').textContent = error.message; } });
document.querySelectorAll('.side-nav[data-panel]').forEach((button) => button.addEventListener('click', () => {
  document.querySelectorAll('.side-nav[data-panel]').forEach((item) => item.classList.remove('active'));
  document.querySelectorAll('.admin-panel').forEach((panel) => panel.classList.add('hidden'));
  button.classList.add('active'); $(`#${button.dataset.panel}`).classList.remove('hidden');
  if (button.dataset.panel === 'scanner-panel') startCamera();
  else stopCamera();
  if (button.dataset.panel === 'tracking-panel') {
    refreshTracking().catch((error) => {
      $('#last-updated').textContent = `Could not refresh tracking: ${error.message}`;
    });
  }
  if (button.dataset.panel === 'records-panel') {
    loadRecords('all')
      .then(() => { $('#records-message').textContent = 'Showing all visit records.'; })
      .catch((error) => { $('#records-message').textContent = error.message; });
  }
}));
$('#logout-button').addEventListener('click', async () => { await api('/api/admin/logout', { method: 'POST' }); location.reload(); });
$('#router-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const rows = [...document.querySelectorAll('.router-row')];
  try { for (const row of rows) await api('/api/admin/routers', { method: 'POST', body: JSON.stringify({ ipAddress: row.querySelector('.router-ip').value, areaName: row.querySelector('.area-name').value }) }); $('#router-message').textContent = 'Mappings saved.'; $('#router-inputs').innerHTML = ''; addRouterRow(); saveRouterDraft(); await loadRouters(); } catch (error) { $('#router-message').textContent = error.message; }
});
$('#refresh-collector-devices').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled) return;
  const originalLabel = button.textContent;
  button.disabled = true;
  button.textContent = 'Refreshing...';
  try {
    await refreshTracking();
  } catch (error) {
    $('#last-updated').textContent = `Could not refresh tracking: ${error.message}`;
  } finally {
    button.disabled = false;
    button.textContent = originalLabel;
  }
});
const today = new Date();
$('#records-date').value = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
$('#records-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try { await loadRecords($('#records-date').value); $('#records-message').textContent = ''; }
  catch (error) { $('#records-message').textContent = error.message; }
});
$('#all-records').addEventListener('click', async () => {
  try { await loadRecords('all'); $('#records-message').textContent = 'Showing all visit records.'; }
  catch (error) { $('#records-message').textContent = error.message; }
});
async function recordScan(value) {
  const token = new URLSearchParams(value.split('?')[1] || '').get('qr') || value;
  if (!token) throw new Error('No QR token found.');
  const result = await api('/api/admin/scan', { method: 'POST', body: JSON.stringify({ token }) });
  const action = result.action === 'time_in' ? 'Time in recorded.' : 'Time out recorded.';
  $('#scan-message').textContent = `${result.name}: ${action}`;
  $('#scan-token').value = '';
  try { await refreshTracking(); }
  catch (error) { $('#scan-message').textContent += ` Live visit list could not refresh: ${error.message}`; }
}
async function submitScan(value) {
  if (scanInProgress) return;
  scanInProgress = true;
  try { await recordScan(value); }
  finally { scanInProgress = false; }
}
$('#scan-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try { await submitScan($('#scan-token').value.trim()); }
  catch (error) { $('#scan-message').textContent = error.message; }
});
async function scanQrImageFile(file) {
  if (!file) return;
  if (scanInProgress) {
    $('#scan-message').textContent = 'A scan is already being processed. Please wait and try again.';
    $('#scan-file').value = '';
    return;
  }
  scanInProgress = true;
  try {
    await stopCamera();
    await loadScannerLibrary();
    qrScanner = qrScanner || new Html5Qrcode('qr-reader');
    const decodedText = await qrScanner.scanFile(file, true);
    await recordScan(decodedText);
  } catch (error) {
    $('#scan-message').textContent = `Could not read or process that QR image: ${error.message}`;
  } finally {
    scanInProgress = false;
    $('#scan-file').value = '';
  }
}
$('#scan-file').addEventListener('change', (event) => {
  scanQrImageFile(event.currentTarget.files[0]);
});

const scannerUpload = $('.scanner-upload');
scannerUpload.addEventListener('dragover', (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  scannerUpload.classList.add('is-dragging');
});
scannerUpload.addEventListener('dragleave', (event) => {
  if (!scannerUpload.contains(event.relatedTarget)) scannerUpload.classList.remove('is-dragging');
});
scannerUpload.addEventListener('drop', async (event) => {
  event.preventDefault();
  scannerUpload.classList.remove('is-dragging');
  const file = event.dataTransfer.files[0];
  if (file) {
    await scanQrImageFile(file);
    return;
  }

  const droppedUrl = event.dataTransfer.getData('text/x-gatepass-qr')
    || event.dataTransfer.getData('text/uri-list').split('\n').find((line) => line && !line.startsWith('#'))
    || event.dataTransfer.getData('text/plain');
  if (!droppedUrl) return;

  try {
    const url = new URL(droppedUrl, window.location.href);
    const isPngDataUrl = url.protocol === 'data:' && /^data:image\/png;base64,/i.test(droppedUrl);
    const isSameOriginQr = url.origin === window.location.origin && /^\/api\/qr\/[^/]+\.png$/.test(url.pathname);
    if (!isPngDataUrl && !isSameOriginQr) throw new Error('Drop a GatePass-generated QR code or choose an image file.');
    const response = await fetch(url.href, { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) throw new Error(`Could not load the generated QR image (HTTP ${response.status}).`);
    const image = await response.blob();
    if (!image.type.startsWith('image/')) throw new Error('The dropped item is not an image.');
    await scanQrImageFile(new File([image], 'gatepass-generated-qr.png', { type: image.type }));
  } catch (error) {
    $('#scan-message').textContent = `Could not use the dropped QR image: ${error.message}`;
  }
});

[$('#admin-qr-image'), $('#generated-qr-detail-image')].forEach((image) => {
  image.addEventListener('dragstart', (event) => {
    if (!image.currentSrc && !image.src) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = 'copy';
    const source = image.currentSrc || image.src;
    event.dataTransfer.setData('text/x-gatepass-qr', source);
    event.dataTransfer.setData('text/plain', source);
  });
});

function formatPersonName(value) {
  return value.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_match, separator, letter) => (
    `${separator}${letter.toUpperCase()}`
  ));
}

const adminQrName = $('#admin-qr-name');
adminQrName.addEventListener('input', () => {
  const start = adminQrName.selectionStart;
  const end = adminQrName.selectionEnd;
  const formatted = formatPersonName(adminQrName.value);
  if (formatted === adminQrName.value) return;
  adminQrName.value = formatted;
  if (start !== null && end !== null) adminQrName.setSelectionRange(start, end);
});
$('#admin-qr-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const message = $('#admin-qr-message');
  const resultElement = $('#admin-qr-result');
  message.textContent = '';
  resultElement.classList.add('hidden');
  try {
    const registration = await api('/api/admin/visitors/qr', {
      method: 'POST',
      body: JSON.stringify({
        name: formatPersonName($('#admin-qr-name').value).trim(),
        email: $('#admin-qr-email').value.trim()
      })
    });
    scheduleGeneratedQrExpiry(registration.expiresAt);
    const safeName = registration.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'visitor';
    $('#admin-qr-image').src = registration.qrImageData;
    $('#admin-qr-caption').textContent = `${registration.name} · ID ${registration.id} · ${registration.date} · Valid until midnight`;
    $('#admin-qr-download').href = `/api/qr/${encodeURIComponent(registration.token)}.png?download=1`;
    $('#admin-qr-download').download = `gatepass-${registration.date}-id-${registration.id}-${safeName}.png`;
    $('#generated-qr-list').classList.add('hidden');
    $('#view-generated-qr-codes').textContent = 'View generated QR codes';
    resultElement.classList.remove('hidden');
    $('#view-generated-qr-codes').classList.add('hidden');
  } catch (error) {
    $('#view-generated-qr-codes').classList.remove('hidden');
    message.textContent = error.message;
  }
});

function clearGeneratedQrView() {
  clearTimeout(generatedQrExpiryTimer);
  generatedQrExpiryTimer = undefined;
  $('#generated-qr-items').replaceChildren();
  $('#generated-qr-list').classList.add('hidden');
  $('#generated-qr-detail').classList.add('hidden');
  $('#generated-qr-detail-image').removeAttribute('src');
  $('#generated-qr-detail-name').textContent = '';
  $('#generated-qr-detail-meta').textContent = '';
  $('#generated-qr-detail-download').removeAttribute('href');
  $('#view-generated-qr-codes').textContent = 'View generated QR codes';
  $('#generated-qr-message').textContent = '';
  $('#admin-qr-result').classList.add('hidden');
  $('#view-generated-qr-codes').classList.remove('hidden');
  $('#admin-qr-form').reset();
}

function scheduleGeneratedQrExpiry(expiresAt) {
  const expiryTime = Date.parse(expiresAt);
  if (!Number.isFinite(expiryTime)) throw new Error('The server returned an invalid QR expiry time.');
  clearTimeout(generatedQrExpiryTimer);
  generatedQrExpiryTimer = setTimeout(clearGeneratedQrView, Math.max(0, expiryTime - Date.now()));
}

function showGeneratedQrDetails(pass, selectedButton) {
  $('#generated-qr-items').querySelectorAll('.generated-qr-name').forEach((button) => {
    button.setAttribute('aria-pressed', String(button === selectedButton));
  });
  const safeName = pass.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'visitor';
  const image = $('#generated-qr-detail-image');
  image.src = pass.qrImageUrl;
  image.alt = `QR code for ${pass.name}, visitor ID ${pass.id}`;
  $('#generated-qr-detail-name').textContent = pass.name;
  $('#generated-qr-detail-meta').textContent = `ID ${pass.id} · ${pass.date}`;
  const download = $('#generated-qr-detail-download');
  download.href = pass.qrDownloadUrl;
  download.download = `gatepass-${pass.date}-id-${pass.id}-${safeName}.png`;
  $('#generated-qr-detail').classList.remove('hidden');
}

async function deleteGeneratedQrPass(pass, button) {
  const restriction = pass.email
    ? ' The visitor history will stay, and this email cannot generate another QR today.'
    : ' The visitor history will stay, and this daily ID will not be reused.';
  if (!window.confirm(`Revoke and remove ${pass.name}'s QR code?${restriction}`)) return;
  const message = $('#generated-qr-message');
  button.disabled = true;
  try {
    await api(`/api/admin/visitors/qr/${encodeURIComponent(pass.token)}`, { method: 'DELETE' });
    $('#generated-qr-detail').classList.add('hidden');
    $('#generated-qr-detail-image').removeAttribute('src');
    if (await loadGeneratedQrPasses()) {
      message.textContent = 'QR code revoked and removed. Visitor history is preserved.';
    }
  } catch (error) {
    message.textContent = `Could not delete the generated QR code: ${error.message}`;
    button.disabled = false;
  }
}

async function loadGeneratedQrPasses() {
  const button = $('#view-generated-qr-codes');
  const section = $('#generated-qr-list');
  const message = $('#generated-qr-message');
  button.disabled = true;
  section.classList.remove('hidden');
  $('#generated-qr-items').replaceChildren();
  $('#generated-qr-detail').classList.add('hidden');
  message.textContent = 'Loading today’s generated QR codes...';
  let loaded = false;
  try {
    const result = await api('/api/admin/visitors/qr');
    if (!Array.isArray(result.passes)) throw new Error('The server returned an invalid generated QR list.');
    result.passes.forEach((pass) => {
      const row = document.createElement('div');
      row.className = 'generated-qr-row';
      const nameButton = document.createElement('button');
      nameButton.className = 'secondary generated-qr-name';
      nameButton.type = 'button';
      nameButton.textContent = pass.name;
      nameButton.setAttribute('aria-pressed', 'false');
      nameButton.addEventListener('click', () => showGeneratedQrDetails(pass, nameButton));
      const deleteButton = document.createElement('button');
      deleteButton.className = 'delete-record generated-qr-delete';
      deleteButton.type = 'button';
      deleteButton.setAttribute('aria-label', `Delete QR for ${pass.name}`);
      deleteButton.title = 'Delete and revoke QR';
      deleteButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16m-10 0V4h4v3m4 0-.8 13H6.8L6 7m3 3v7m6-7v7"></path></svg>';
      deleteButton.addEventListener('click', () => deleteGeneratedQrPass(pass, deleteButton));
      row.append(nameButton, deleteButton);
      $('#generated-qr-items').append(row);
    });
    message.textContent = result.passes.length
      ? `${result.passes.length} QR code${result.passes.length === 1 ? '' : 's'} generated today. This list clears at midnight.`
      : 'No visitor QR codes have been generated by the admin today.';
    scheduleGeneratedQrExpiry(result.expiresAt);
    loaded = true;
  } catch (error) {
    message.textContent = `Could not load generated QR codes: ${error.message}`;
  } finally {
    button.disabled = false;
  }
  return loaded;
}

$('#admin-qr-done').addEventListener('click', () => {
  $('#admin-qr-result').classList.add('hidden');
  $('#admin-qr-form').reset();
  $('#view-generated-qr-codes').classList.remove('hidden');
  $('#admin-qr-name').focus();
});
$('#generated-qr-detail-done').addEventListener('click', () => {
  $('#generated-qr-detail').classList.add('hidden');
  $('#generated-qr-detail-image').removeAttribute('src');
  $('#generated-qr-items').querySelectorAll('.generated-qr-name').forEach((button) => {
    button.setAttribute('aria-pressed', 'false');
  });
});
$('#view-generated-qr-codes').addEventListener('click', () => {
  const section = $('#generated-qr-list');
  const button = $('#view-generated-qr-codes');
  if (!section.classList.contains('hidden')) {
    section.classList.add('hidden');
    button.textContent = 'View generated QR codes';
    return;
  }
  button.textContent = 'Hide generated QR codes';
  loadGeneratedQrPasses();
});

async function startCamera() {
  scannerShouldRun = true;
  if (scannerStarted || scannerStarting || scannerStopping) return;
  scannerStarting = true;
  $('#scan-message').textContent = 'Loading QR scanner...';
  try {
    await loadScannerLibrary();
    if (!scannerShouldRun) return;
    $('#scan-message').textContent = 'Requesting camera permission...';
    qrScanner = qrScanner || new Html5Qrcode('qr-reader');
    await qrScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 220, height: 220 } },
      async (decodedText) => {
        if (scanInProgress) return;
        scanInProgress = true;
        $('#scan-token').value = decodedText;
        try { await recordScan(decodedText); }
        catch (error) { $('#scan-message').textContent = error.message; }
        finally {
          await stopCamera();
          scanInProgress = false;
        }
      },
      () => {}
    );
    scannerStarted = true;
    $('#qr-reader').classList.add('is-scanning');
    if (!scannerShouldRun) {
      scannerStarting = false;
      await stopCamera();
      return;
    }
    $('#start-camera').classList.add('hidden');
    $('#scan-message').textContent = 'Camera ready. Point it at the user QR code.';
  } catch (error) {
    scannerShouldRun = false;
    $('#qr-reader').classList.remove('is-scanning');
    $('#scan-message').textContent = `Camera could not open. ${error.message} Check camera permission and try again.`;
  } finally {
    scannerStarting = false;
    if (scannerShouldRun && !scannerStarted && !scannerStopping) startCamera();
  }
}
function loadScannerLibrary() {
  if (window.Html5Qrcode) return Promise.resolve();
  if (!scannerLibraryPromise) {
    scannerLibraryPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/html5-qrcode.min.js';
      script.async = true;
      script.onload = () => {
        if (window.Html5Qrcode) resolve();
        else {
          scannerLibraryPromise = undefined;
          reject(new Error('The QR scanner library did not initialize.'));
        }
      };
      script.onerror = () => {
        scannerLibraryPromise = undefined;
        reject(new Error('Could not load the QR scanner library. Check your connection and retry.'));
      };
      document.head.append(script);
    });
  }
  return scannerLibraryPromise;
}
async function stopCamera() {
  scannerShouldRun = false;
  if (scannerStarting || scannerStopping || !scannerStarted || !qrScanner) return;
  scannerStopping = true;
  scannerStarted = false;
  try {
    await qrScanner.stop();
  } catch (error) {
    $('#scan-message').textContent = `Could not stop the camera: ${error.message}`;
  } finally {
    scannerStopping = false;
    $('#qr-reader').classList.remove('is-scanning');
    $('#start-camera').classList.remove('hidden');
    if (scannerShouldRun && !$('#scanner-panel').classList.contains('hidden')) startCamera();
  }
}
$('#start-camera').addEventListener('click', startCamera);
setInterval(() => {
  if (!$('#dashboard').classList.contains('hidden')
    && !$('#tracking-panel').classList.contains('hidden')
    && document.visibilityState === 'visible') {
    refreshTracking().catch((error) => {
      $('#last-updated').textContent = `Could not refresh tracking: ${error.message}`;
    });
  }
}, 3000);
restoreVisitorSession();
api('/api/admin/me').then((result) => { if (result.authenticated) showDashboard(); });
