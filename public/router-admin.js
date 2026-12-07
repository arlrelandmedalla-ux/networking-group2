async function openRouterAdminWindow(ipAddress, pairingUrl, fetchImpl = (...args) => fetch(...args)) {
  if (!pairingUrl) {
    throw new Error(`The collector has no local connection for ${ipAddress}. Run "npm run collector:install-startup" once on the laptop; npm run dev is not needed.`);
  }
  const response = await fetchImpl(`${pairingUrl}/open-admin`, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'omit'
  });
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
