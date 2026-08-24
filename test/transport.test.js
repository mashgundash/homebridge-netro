'use strict';

// The HTTPS layer of lib/api.js is the one piece platform.test.js cannot reach: it substitutes
// _request wholesale. Yet a request that never settles is what used to leave the plugin inert
// until Homebridge was restarted, because discovery and polling share a single chain. Only the
// Node boundary (https.request) is replaced here; the plugin's own settle logic runs untouched.

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const { NetroApi } = require('../lib/api');

const log = {
  info() {}, warn() {}, error() {}, debug() {},
};

// Drives one pathological exchange and returns how the promise settled, with a hard ceiling so a
// promise that never settles fails the test instead of hanging the runner.
async function exchange(script, { timeoutMs = 300 } = {}) {
  const original = https.request;
  https.request = (options, callback) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {};
    req.destroy = (err) => {
      if (err) {
        process.nextTick(() => req.emit('error', err));
      }
    };
    const res = new EventEmitter();
    res.setEncoding = () => {};
    res.statusCode = 200;
    // The plugin attaches its listeners synchronously after https.request returns.
    process.nextTick(() => {
      callback(res);
      process.nextTick(() => script(req, res));
    });
    return req;
  };

  const api = new NetroApi({ log, timeoutMs });
  const never = Symbol('never settled');
  try {
    const outcome = await Promise.race([
      api.info('serial123').then((value) => ({ resolved: value }), (error) => ({ error })),
      new Promise((resolve) => {
        const t = setTimeout(() => resolve(never), timeoutMs * 10);
        t.unref();
      }),
    ]);
    assert.notEqual(outcome, never, 'the promise never settled: the polling chain would stop here for good');
    return outcome;
  } finally {
    https.request = original;
  }
}

// A connection cut in the middle of the body emits neither 'end' nor an error, and a destroyed
// socket never fires 'timeout' either. Only the overall deadline can end this request.
test('a response cut off mid-body still settles instead of hanging for ever', async () => {
  const outcome = await exchange((req, res) => {
    res.emit('data', '{"status":"OK","data":');
  });

  assert.ok(outcome.error, 'a truncated body has to be reported as a failure');
  assert.match(outcome.error.message, /timed out/);
});

// A socket that times out is destroyed, and the reset that follows arrives afterwards. The first
// failure is the one that has to be reported; the later events must not settle the promise again.
test('a socket timeout wins over the reset that follows it', async () => {
  const outcome = await exchange((req) => {
    req.emit('timeout');
    const late = setTimeout(() => req.emit('error', new Error('ECONNRESET after destroy')), 20);
    late.unref();
  });

  assert.ok(outcome.error);
  assert.match(outcome.error.message, /timed out/, 'the reported cause must be the timeout, not the reset it caused');
});

test('a body larger than the ceiling is refused instead of being buffered whole', async () => {
  const outcome = await exchange((req, res) => {
    res.emit('data', 'x'.repeat(5 * 1024 * 1024));
    res.emit('data', 'x'.repeat(5 * 1024 * 1024));
  });

  assert.ok(outcome.error);
  assert.match(outcome.error.message, /exceeded/);
});

test('a well-formed answer resolves and its quota block is recorded', async () => {
  const original = https.request;
  https.request = (options, callback) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {};
    req.destroy = () => {};
    const res = new EventEmitter();
    res.setEncoding = () => {};
    res.statusCode = 200;
    process.nextTick(() => {
      callback(res);
      process.nextTick(() => {
        res.emit('data', JSON.stringify({
          status: 'OK',
          meta: { token_limit: 2000, token_remaining: 1234, token_reset: '2026-08-25T00:00:00' },
          data: { device: { serial: 'serial123', zones: [] } },
        }));
        res.emit('end');
      });
    });
    return req;
  };

  try {
    const api = new NetroApi({ log, timeoutMs: 300 });
    const body = await api.info('serial123');
    assert.equal(body.status, 'OK');
    assert.equal(api._quotaFor('serial123').remaining, 1234, 'the quota has to be read from a real exchange too');
  } finally {
    https.request = original;
  }
});

/* ------------------------------------------------------- the four write endpoints ----------- */

// Every platform test replaces _request wholesale, so nothing above this line ever serialised a
// POST. A regression that dropped req.write, switched the verb or broke Content-Length would have
// left the whole suite green while no watering command could reach the controller again.
function capturePost(call) {
  const original = https.request;
  const seen = { options: null, chunks: [] };
  https.request = (options, callback) => {
    seen.options = options;
    const req = new EventEmitter();
    req.write = (chunk) => { seen.chunks.push(String(chunk)); };
    req.end = () => {
      const res = new EventEmitter();
      res.setEncoding = () => {};
      res.statusCode = 200;
      process.nextTick(() => {
        callback(res);
        process.nextTick(() => {
          res.emit('data', JSON.stringify({ status: 'OK', meta: { token_limit: 2000, token_remaining: 10 }, data: {} }));
          res.emit('end');
        });
      });
    };
    req.destroy = () => {};
    return req;
  };

  const api = new NetroApi({ log, timeoutMs: 300 });
  return call(api).then((body) => {
    https.request = original;
    return { ...seen, body: seen.chunks.join('') };
  }, (err) => {
    https.request = original;
    throw err;
  });
}

test('water.json is sent as a POST carrying the zone, the duration and the key', async () => {
  const sent = await capturePost((api) => api.water('serial123', [3], 12));

  assert.equal(sent.options.method, 'POST');
  assert.equal(sent.options.hostname, 'api.netrohome.com');
  assert.equal(sent.options.path, '/npa/v1/water.json');
  assert.equal(sent.options.headers['Content-Type'], 'application/json');
  assert.equal(sent.options.headers['Content-Length'], Buffer.byteLength(sent.body),
    'a wrong Content-Length makes the server hang or reject the body');
  assert.deepEqual(JSON.parse(sent.body), { key: 'serial123', zones: [3], duration: 12 });
});

test('stop_water.json is sent as a POST and carries no zone at all', async () => {
  const sent = await capturePost((api) => api.stopWater('serial123'));

  assert.equal(sent.options.method, 'POST');
  assert.equal(sent.options.path, '/npa/v1/stop_water.json');
  assert.deepEqual(JSON.parse(sent.body), { key: 'serial123' },
    'the endpoint takes the key only: any zone field here would be a misunderstanding of its scope');
});

test('no_water.json and set_status.json send the values the switches promise', async () => {
  const suspend = await capturePost((api) => api.noWater('serial123', 4));
  assert.equal(suspend.options.path, '/npa/v1/no_water.json');
  assert.deepEqual(JSON.parse(suspend.body), { key: 'serial123', days: 4 });

  const off = await capturePost((api) => api.setStatus('serial123', false));
  assert.equal(off.options.path, '/npa/v1/set_status.json');
  assert.deepEqual(JSON.parse(off.body), { key: 'serial123', status: 0 });

  const on = await capturePost((api) => api.setStatus('serial123', true));
  assert.deepEqual(JSON.parse(on.body), { key: 'serial123', status: 1 });
});

test('a GET carries its parameters in the query string and writes no body', async () => {
  const sent = await capturePost((api) => api.info('serial123'));

  assert.equal(sent.options.method, 'GET');
  assert.equal(sent.options.path, '/npa/v1/info.json?key=serial123');
  assert.equal(sent.chunks.length, 0, 'a GET must not write a body');
  assert.equal(sent.options.headers['Content-Length'], undefined);
});

// The ceiling is expressed in bytes but the response arrives as a string, whose length counts
// UTF-16 units. An emoji costs one unit per two bytes, so a body well over the limit slipped
// through and was buffered and parsed whole.
test('the size ceiling counts bytes, not JavaScript string units', async () => {
  const emoji = '🚿';
  const chunk = emoji.repeat(1100000);
  assert.ok(Buffer.byteLength(chunk, 'utf8') > 4 * 1024 * 1024, 'the body has to be over the ceiling in bytes');
  assert.ok(chunk.length < 4 * 1024 * 1024, 'and under it in string units, or the test proves nothing');

  const outcome = await exchange((req, res) => {
    res.emit('data', chunk);
  });

  assert.ok(outcome.error);
  assert.match(outcome.error.message, /exceeded/);
});
