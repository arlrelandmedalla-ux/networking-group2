function getPairingAction(checks, pairedDeviceIds, sessionClaimedToday) {
  const detectedLinks = checks.filter((item) => item?.deviceDetected && item.deviceId);
  if (!detectedLinks.length) {
    return { type: 'waiting', link: null };
  }
  if (!sessionClaimedToday) return { type: 'auto-pair', link: detectedLinks[0] };
  const unpairedLink = detectedLinks.find((item) => !pairedDeviceIds.has(item.deviceId));
  if (unpairedLink) {
    return { type: 'auto-pair', link: unpairedLink };
  }
  if (detectedLinks.length) return { type: 'paired', link: detectedLinks[0] };
  return { type: 'waiting', link: null };
}

const visitorPairing = { getPairingAction };
if (typeof module !== 'undefined' && module.exports) module.exports = visitorPairing;
else window.VisitorPairing = visitorPairing;
