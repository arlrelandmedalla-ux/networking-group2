async function openRouterAdminWindow(ipAddress, pairingUrl, fetchImpl = (...args) => fetch(...args), timeoutMs = 15000) {
  if (!pairingUrl) {
    throw new Error(`The collector has no local connection for ${ipAddress}. Run "npm run collector:install-startup" once on the laptop; npm run dev is not needed.`);
  }
  const openUrl = new URL(pairingUrl);
  openUrl.hostname = '127.0.0.1';
  openUrl.pathname = '/open-admin';
  openUrl.search = '';
  openUrl.hash = '';
  openUrl.searchParams.set('routerIp', ipAddress);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(openUrl.toString(), {
      method: 'POST',
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Timed out waiting for the router collector to open Chrome for ${ipAddress}. Check that the collector is running.`);
    }
    throw new Error(`Could not connect to the local router collector: ${error.message}`);
  } finally {
    clearTimeout(timeout);
  }
  let result;
  try {
    result = await response.json();
  } catch (error) {
    throw new Error(`Could not read the collector response: ${error.message}`);
  }
  if (!response.ok) throw new Error(result?.error || `The collector returned HTTP ${response.status}.`);
  if (!result?.ok) throw new Error('The collector did not open its router window.');
  return true;
}

const routerAdmin = { openRouterAdminWindow };
if (typeof module !== 'undefined' && module.exports) module.exports = routerAdmin;
else window.RouterAdmin = routerAdmin;
