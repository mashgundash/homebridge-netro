'use strict';

// The Netro serial IS the API key: whoever reads it can start and stop the watering. Users paste
// Homebridge logs into GitHub issues, so no code path may ever print it whole. These tests are the
// lock on that property — the fix is one careless template literal away from coming back.

const test = require('node:test');
const assert = require('node:assert/strict');

const util = require('../lib/util');
const { NetroPlatform } = require('../platform');

const SERIAL = '0011aabbccdd';

test('a masked serial keeps only what tells two controllers apart', () => {
  assert.equal(util.maskSerial(SERIAL), '****ccdd');
  assert.equal(util.maskSerial('  0011aabbccdd  '), '****ccdd', 'surrounding blanks are not part of the key');
});

test('a serial too short to mask reveals nothing at all', () => {
  // Better an unhelpful label than four characters out of a five-character key.
  for (const value of ['abcd', 'abc', '', null, undefined]) {
    assert.equal(util.maskSerial(value), '****', `${JSON.stringify(value)} must not leak`);
  }
});

// Captures every argument, unlike the logger used by platform.test.js, which keeps only the format
// string — a substituted secret would slip straight through that one.
function recordingLog() {
  const lines = [];
  const rec = (level) => (...args) => lines.push(`${level} ${args.map(String).join(' ')}`);
  return {
    lines,
    log: { info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug'), log: rec('info') },
  };
}

// Just enough HAP for the constructor to reach _readDevices(): the custom characteristics are
// built from these before the device list is parsed.
function api() {
  class Characteristic {
    constructor(displayName, UUID, props) {
      Object.assign(this, { displayName, UUID, props });
    }
  }
  return {
    hap: {
      Characteristic,
      Service: {},
      Formats: { STRING: 'string' },
      Perms: { PAIRED_READ: 'pr', NOTIFY: 'ev' },
      Categories: {},
      uuid: { generate: (seed) => seed },
    },
    on: () => {},
    registerPlatformAccessories: () => {},
    unregisterPlatformAccessories: () => {},
    updatePlatformAccessories: () => {},
  };
}

test('the default log label carries the masked serial, never the key', () => {
  const { log, lines } = recordingLog();
  const platform = new NetroPlatform(log, { platform: 'Netro', devices: [{ serial: SERIAL }] }, api());

  const [device] = platform.devices;
  assert.equal(device.serial, SERIAL, 'the device still knows its real serial — only the label is masked');
  assert.equal(device.label, 'Netro ****ccdd');
  assert.ok(!lines.some((l) => l.includes(SERIAL)), `startup logs leak the key: ${lines.join(' | ')}`);
});

test('a custom name replaces the label entirely, so nothing is derived from the key', () => {
  const { log } = recordingLog();
  const platform = new NetroPlatform(log, {
    platform: 'Netro',
    devices: [{ serial: SERIAL, name: 'Goutte à goutte' }],
  }, api());

  assert.equal(platform.devices[0].label, 'Goutte à goutte');
});

test('the duplicate-serial error names the device without handing over the key', () => {
  const { log, lines } = recordingLog();
  new NetroPlatform(log, {
    platform: 'Netro',
    devices: [{ serial: SERIAL }, { serial: SERIAL }],
  }, api());

  const duplicate = lines.find((l) => l.includes('listed twice'));
  assert.ok(duplicate, 'the duplicate entry still has to be reported');
  assert.ok(duplicate.includes('****ccdd'), 'the report must stay useful');
  assert.ok(!duplicate.includes(SERIAL), `the duplicate report leaks the key: ${duplicate}`);
});

test('masking the label does not touch the HomeKit identity of an accessory', () => {
  // The accessory UUIDs are derived from the raw serial in lib/uuid-seeds.js. Should this ever be
  // fed the label instead, every paired accessory would silently lose its room and automations.
  const { uuidSeeds } = require('../lib/uuid-seeds');

  assert.equal(uuidSeeds.zone(SERIAL, 3), 'netro-0011aabbccdd-zone-3');
  assert.equal(uuidSeeds.sensor(SERIAL), 'netro-0011aabbccdd-sensor');
  for (const seed of Object.values(uuidSeeds).map((fn) => fn(SERIAL, 1))) {
    assert.ok(!seed.includes('****'), 'a masked serial must never reach a UUID seed');
  }
});
