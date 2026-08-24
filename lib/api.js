'use strict';

const https = require('https');
const { parseNetroTime, localDateString } = require('./util');

const HOST = 'api.netrohome.com';
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOW_TOKEN_THRESHOLD = 200;
const QUOTA_LOG_INTERVAL_MS = 3600000;

function nextUtcMidnight() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

const ERROR_MESSAGES = {
  1: 'invalid key',
  3: 'daily quota exceeded',
  4: 'invalid device or sensor',
  5: 'Netro internal error',
  6: 'invalid parameter',
};

class NetroApiError extends Error {
  constructor(message, { code = null, httpStatus = null } = {}) {
    super(message);
    this.name = 'NetroApiError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

class NetroApi {
  constructor({ log, apiVersion = 'v1', apiKey = null, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.log = log;
    this.basePath = `/npa/${apiVersion}/`;
    this.apiKey = apiKey || null;
    this.timeoutMs = timeoutMs;

    // Netro counts 2000 calls per device and per day, so each key owns its own budget:
    // one exhausted device must not silence the others. With a V2 account key every device
    // shares a single bucket, which _key() already reflects by returning the same key.
    this.quota = new Map();
  }

  // V2 authenticates with an account-wide API key; V1 uses the device serial itself.
  _key(serial) {
    return this.apiKey || serial;
  }

  _quotaFor(key) {
    let entry = this.quota.get(key);
    if (!entry) {
      entry = { limit: null, remaining: null, resetAt: null, blockedUntil: 0, lastLog: 0 };
      this.quota.set(key, entry);
    }
    return entry;
  }

  // A device whose calls are already suspended costs nothing, so its empty budget must not
  // slow down the polling of the devices that are still being queried.
  isLowOnTokens() {
    const now = Date.now();
    for (const q of this.quota.values()) {
      if (q.blockedUntil > now) {
        continue;
      }
      if (q.limit > 0 && q.remaining !== null && q.remaining < LOW_TOKEN_THRESHOLD) {
        return true;
      }
    }
    return false;
  }

  // Zero for as long as one device can still be called; otherwise the soonest reset.
  blockedUntilAll() {
    const now = Date.now();
    let earliest = 0;
    for (const q of this.quota.values()) {
      if (q.blockedUntil <= now) {
        return 0;
      }
      earliest = earliest === 0 ? q.blockedUntil : Math.min(earliest, q.blockedUntil);
    }
    return earliest;
  }

  quotaSummary() {
    const parts = [];
    for (const q of this.quota.values()) {
      if (q.limit !== null) {
        parts.push(`${q.remaining}/${q.limit}`);
      }
    }
    return parts.length > 0 ? `${parts.join(', ')} calls left today` : 'unknown';
  }

  info(serial) {
    return this._get('info.json', { key: this._key(serial) });
  }

  sensorData(serial) {
    return this._get('sensor_data.json', {
      key: this._key(serial),
      start_date: localDateString(-2),
      end_date: localDateString(0),
    });
  }

  // Yesterday is included on purpose: Netro files a schedule under the local date it started on,
  // so a cycle running from 23:50 to 00:10 disappears from a today-only window while the water
  // is still flowing — and the caller would then close the valve in HomeKit.
  schedules(serial) {
    return this._get('schedules.json', {
      key: this._key(serial),
      start_date: localDateString(-1),
      end_date: localDateString(0),
    });
  }

  moistures(serial) {
    return this._get('moistures.json', {
      key: this._key(serial),
      start_date: localDateString(-1),
      end_date: localDateString(0),
    });
  }

  water(serial, zones, durationMinutes) {
    return this._post('water.json', { key: this._key(serial), zones, duration: durationMinutes });
  }

  stopWater(serial) {
    return this._post('stop_water.json', { key: this._key(serial) });
  }

  noWater(serial, days) {
    return this._post('no_water.json', { key: this._key(serial), days });
  }

  setStatus(serial, enabled) {
    return this._post('set_status.json', { key: this._key(serial), status: enabled ? 1 : 0 });
  }

  _get(endpoint, query) {
    return this._request('GET', endpoint, { query });
  }

  _post(endpoint, body) {
    return this._request('POST', endpoint, { body });
  }

  _request(method, endpoint, { query = null, body = null } = {}) {
    // Every endpoint carries the Netro key in its query or its body; that key is the unit
    // the daily budget is counted against.
    const quota = this._quotaFor((query && query.key) || (body && body.key) || '');
    if (Date.now() < quota.blockedUntil) {
      const resetsAt = new Date(quota.blockedUntil).toISOString();
      return Promise.reject(new NetroApiError(
        `Netro daily quota exhausted, no call will be made before ${resetsAt}`,
        { code: 3 },
      ));
    }

    return new Promise((resolve, reject) => {
      let path = this.basePath + endpoint;
      if (query) {
        const qs = new URLSearchParams(query).toString();
        if (qs) {
          path += `?${qs}`;
        }
      }

      const payload = body ? JSON.stringify(body) : null;
      const headers = { Accept: 'application/json' };
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      // A connection reset in the middle of the body emits neither 'end' nor an error on the
      // request, and a destroyed socket never fires 'timeout' either. Without a single settle
      // path and an overall deadline the promise stays pending, and the polling chain that
      // awaits it never schedules its next run.
      let settled = false;
      let deadline = null;
      const settle = (action, value) => {
        if (settled) {
          return;
        }
        settled = true;
        if (deadline) {
          clearTimeout(deadline);
        }
        action(value);
      };
      const fail = (err) => settle(reject, err instanceof NetroApiError
        ? err
        : new NetroApiError(`Netro API request failed on ${endpoint}: ${err.message}`));

      const req = https.request({ method, hostname: HOST, path, headers, timeout: this.timeoutMs }, (res) => {
        res.setEncoding('utf8');
        let raw = '';
        let bytes = 0;
        let oversized = false;
        res.on('data', (chunk) => {
          if (oversized) {
            return;
          }
          raw += chunk;
          // setEncoding('utf8') hands over a string, whose length counts UTF-16 units and not the
          // bytes this ceiling is expressed in.
          bytes += Buffer.byteLength(chunk, 'utf8');
          if (bytes > MAX_BODY_BYTES) {
            oversized = true;
            req.destroy(new NetroApiError(`Netro API response for ${endpoint} exceeded ${MAX_BODY_BYTES} bytes`));
          }
        });
        res.on('error', (err) => fail(err));
        res.on('end', () => {
          if (oversized) {
            return;
          }
          try {
            settle(resolve, this._interpret(res.statusCode, raw, endpoint, quota));
          } catch (err) {
            settle(reject, err);
          }
        });
      });

      deadline = setTimeout(() => {
        req.destroy();
        settle(reject, new NetroApiError(`Netro API timed out after ${this.timeoutMs} ms on ${endpoint}`));
      }, this.timeoutMs);
      deadline.unref();

      req.on('timeout', () => {
        req.destroy(new NetroApiError(`Netro API timed out after ${this.timeoutMs} ms on ${endpoint}`));
      });
      req.on('error', (err) => fail(err));

      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  }

  _interpret(httpStatus, raw, endpoint, quota) {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }

    // Netro returns its own error envelope with HTTP 400, so the quota block and the
    // error codes must be read before any status-code check.
    if (parsed && parsed.meta) {
      this._recordQuota(parsed.meta, quota);
    }

    if (parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const first = parsed.errors[0] || {};
      const code = Number(first.code);
      if (code === 3) {
        this._blockUntilReset(quota);
      }
      const message = first.message || ERROR_MESSAGES[code] || 'unknown error';
      throw new NetroApiError(`Netro error ${code} on ${endpoint}: ${message}`, { code, httpStatus });
    }

    if (httpStatus < 200 || httpStatus >= 300) {
      throw new NetroApiError(`HTTP ${httpStatus} from ${endpoint}: ${raw.slice(0, 200)}`, { httpStatus });
    }
    if (!parsed) {
      throw new NetroApiError(`Invalid JSON from ${endpoint}: ${raw.slice(0, 200)}`, { httpStatus });
    }
    if (parsed.status !== 'OK') {
      throw new NetroApiError(`Unexpected status "${parsed.status}" from ${endpoint}`, { httpStatus });
    }
    return parsed;
  }

  _recordQuota(meta, quota) {
    const limit = Number(meta.token_limit);
    // An invalid key answers with token_limit 0; treating that as an exhausted quota
    // would silence the real error.
    if (!Number.isFinite(limit) || limit <= 0) {
      return;
    }
    quota.limit = limit;
    const remaining = Number(meta.token_remaining);
    quota.remaining = Number.isFinite(remaining) ? remaining : null;
    quota.resetAt = parseNetroTime(meta.token_reset);

    const now = Date.now();
    if (now - quota.lastLog >= QUOTA_LOG_INTERVAL_MS) {
      quota.lastLog = now;
      const resetsAt = quota.resetAt ? new Date(quota.resetAt).toISOString() : 'unknown';
      const line = `[Quota] ${quota.remaining}/${quota.limit} calls left today, resets at ${resetsAt}.`;
      if (quota.limit > 0 && quota.remaining !== null && quota.remaining < LOW_TOKEN_THRESHOLD) {
        this.log.warn(`${line} Polling slows down below ${LOW_TOKEN_THRESHOLD} calls left.`);
      } else {
        this.log.info(line);
      }
    }
  }

  // Netro resets the daily budget at UTC midnight. Falling back to "in one hour" would let the
  // plugin start firing refused calls again in the middle of the day.
  _blockUntilReset(quota) {
    const reset = quota.resetAt && quota.resetAt > Date.now()
      ? quota.resetAt
      : nextUtcMidnight();
    if (reset > quota.blockedUntil) {
      quota.blockedUntil = reset;
      this.log.error('[Quota] Netro daily quota exceeded for this device — its calls are suspended until %s.',
        new Date(reset).toISOString());
    }
  }
}

module.exports = { NetroApi, NetroApiError, LOW_TOKEN_THRESHOLD };
