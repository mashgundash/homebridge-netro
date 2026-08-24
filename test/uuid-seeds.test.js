'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { uuidSeeds } = require('../lib/uuid-seeds');
const { sanitizeName, parseNetroTime, firmwareRevision, clamp, toInt, toFiniteNumber } = require('../lib/util');

// Independent copy of hap-nodejs' uuid.generate, so a change in that library cannot make this
// test agree with the plugin by accident.
function hapUuid(data) {
  const sha1 = crypto.createHash('sha1').update(data).digest('hex');
  let i = -1;
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    i += 1;
    return c === 'y' ? ((parseInt(`0x${sha1[i]}`, 16) & 0x3) | 0x8).toString(16) : sha1[i];
  });
}

test('the zone seed still produces the identifier of the paired accessory', () => {
  assert.equal(uuidSeeds.zone('0011aabbccdd', 3), 'netro-0011aabbccdd-zone-3');
  assert.equal(hapUuid(uuidSeeds.zone('0011aabbccdd', 3)), '3face744-505b-4478-b6d2-0ebe704eeac1');
});

test('every seed keeps its published shape', () => {
  assert.equal(uuidSeeds.sensor('abc'), 'netro-abc-sensor');
  assert.equal(uuidSeeds.controller('abc'), 'netro-abc-controller');
  assert.equal(uuidSeeds.irrigation('abc'), 'netro-abc-irrigation');
});

test('accented zone names survive HomeKit sanitising', () => {
  assert.equal(sanitizeName('Goutte à goutte', 'Zone 3'), 'Goutte à goutte');
  assert.equal(sanitizeName('#Gazon 🚿', 'Zone 2'), 'Gazon');
  assert.equal(sanitizeName('  ', 'Zone 7'), 'Zone 7');
  assert.equal(sanitizeName(null, 'Zone 7'), 'Zone 7');
});

test('Netro timestamps are read as UTC even without a zone designator', () => {
  assert.equal(parseNetroTime('2026-08-24T12:24:17'), Date.parse('2026-08-24T12:24:17Z'));
  assert.equal(parseNetroTime('2026-08-24T12:24:17Z'), Date.parse('2026-08-24T12:24:17Z'));
  assert.equal(parseNetroTime('not a date'), null);
  assert.equal(parseNetroTime(undefined), null);
});

test('firmware revisions HomeKit would reject fall back to a valid value', () => {
  assert.equal(firmwareRevision('3.1.0'), '3.1.0');
  assert.equal(firmwareRevision('3.1'), '3.1');
  assert.equal(firmwareRevision('rev-B'), '1.0.0');
  assert.equal(firmwareRevision(null), '1.0.0');
});

test('zone filters accept the numbers a hand-edited config.json produces', () => {
  assert.equal(toInt('3'), 3);
  assert.equal(toInt(3), 3);
  assert.equal(toInt('zone 3'), null);
  assert.equal(clamp(7200, 60, 3600), 3600);
});

test('a missing sensor reading is not a measurement of zero', () => {
  for (const absent of [null, undefined, '', '   ', false, true, [], {}, NaN, 'abc']) {
    assert.equal(toFiniteNumber(absent), null, `${JSON.stringify(absent)} must not read as a number`);
  }
  assert.equal(toFiniteNumber(0), 0);
  assert.equal(toFiniteNumber('0'), 0);
  assert.equal(toFiniteNumber(23.5), 23.5);
  assert.equal(toFiniteNumber('95.5'), 95.5);
  assert.equal(toFiniteNumber(-4), -4);
});
