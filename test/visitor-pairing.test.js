const assert = require('node:assert/strict');
const test = require('node:test');
const { getPairingAction } = require('../public/visitor-pairing');

test('automatically connects the first detected phone for the daily session', () => {
  const link = { areaName: 'Area 1', deviceDetected: true, deviceId: 'a'.repeat(64) };
  assert.deepEqual(getPairingAction([link], new Set(), false), { type: 'auto-pair', link });
});

test('reclaims the daily session on a new day even when the device ID is known', () => {
  const link = { areaName: 'Area 1', deviceDetected: true, deviceId: 'a'.repeat(64) };
  assert.deepEqual(getPairingAction([link], new Set([link.deviceId]), false), {
    type: 'auto-pair',
    link
  });
});

test('automatically links a new router device ID in the active browser session', () => {
  const oldDeviceId = 'a'.repeat(64);
  const newLink = { areaName: 'Area 2', deviceDetected: true, deviceId: 'b'.repeat(64) };
  const checks = [
    { areaName: 'Area 1', deviceDetected: false, deviceId: null },
    newLink
  ];
  assert.deepEqual(getPairingAction(checks, new Set([oldDeviceId]), true), {
    type: 'auto-pair',
    link: newLink
  });
});

test('waits for router detection before automatic pairing', () => {
  const link = { areaName: 'Area 2', deviceDetected: false, deviceId: null };
  assert.deepEqual(getPairingAction([link], new Set(), true), {
    type: 'waiting',
    link: null
  });
});

test('recognizes a device already linked in the active browser session', () => {
  const link = { areaName: 'Area 2', deviceDetected: true, deviceId: 'a'.repeat(64) };
  assert.deepEqual(getPairingAction([link], new Set([link.deviceId]), true), {
    type: 'paired',
    link
  });
});
