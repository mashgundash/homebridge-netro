'use strict';

// Runs in its own process so the timezone can be pinned before anything reads a date. The bug this
// locks only shows on the two days a year a daylight saving change happens, which is exactly why
// it survived every other test.
process.env.TZ = 'Europe/Paris';

const test = require('node:test');
const assert = require('node:assert/strict');

const { localDateString } = require('../lib/util');

// 30 March 2026 is the day clocks go forward in Paris: that day is 23 hours long, so subtracting
// 86 400 000 ms from half past midnight lands on the 28th and the request would start a day early.
test('the day before is a calendar day, not 86 400 000 milliseconds', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-30T00:30:00+02:00') });

  assert.equal(localDateString(0), '2026-03-30');
  assert.equal(localDateString(-1), '2026-03-29', 'the day the clocks changed is not 24 hours long');
  assert.equal(localDateString(-2), '2026-03-28');
});

// 25 October 2026 is the day clocks go back: that day is 25 hours long.
test('the same holds the day the clocks go back', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-26T00:30:00+01:00') });

  assert.equal(localDateString(0), '2026-10-26');
  assert.equal(localDateString(-1), '2026-10-25');
});

test('a month boundary is crossed correctly', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-01T10:00:00+01:00') });

  assert.equal(localDateString(0), '2026-03-01');
  assert.equal(localDateString(-1), '2026-02-28');
});
