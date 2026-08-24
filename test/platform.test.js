'use strict';

// The Netro controller cannot be exercised for real (see CHANGELOG 2.0.0, "Not verified on
// hardware"), so every command path is driven here against a substituted transport: the plugin
// runs unmodified and only lib/api.js' HTTP layer is replaced. These tests are the reason the
// watering commands can be trusted without a live device.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { NetroApi, NetroApiError } = require('../lib/api');
const { NetroPlatform } = require('../platform');

/* ------------------------------------------------------------------ HAP double ------------- */

function hapUuid(data) {
  const sha1 = crypto.createHash('sha1').update(data).digest('hex');
  let i = -1;
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    i += 1;
    return c === 'y' ? ((parseInt(`0x${sha1[i]}`, 16) & 0x3) | 0x8).toString(16) : sha1[i];
  });
}

class Characteristic {
  constructor(displayName, UUID, props) {
    this.displayName = displayName;
    this.UUID = UUID;
    this.props = props || {};
    this.value = null;
    this.getHandler = null;
    this.setHandler = null;
  }

  onGet(handler) {
    this.getHandler = handler;
    return this;
  }

  onSet(handler) {
    this.setHandler = handler;
    return this;
  }

  // What hap-nodejs does when a controller writes: run the handler, and only commit the value
  // when it resolves. A handler that throws leaves the previous value in place.
  async writeFromHomeKit(value) {
    if (this.setHandler) {
      await this.setHandler(value);
    }
    this.value = value;
    return this.value;
  }

  async readFromHomeKit() {
    return this.getHandler ? this.getHandler() : this.value;
  }
}

function defineCharacteristic(name, members = {}) {
  const uuid = hapUuid(`characteristic:${name}`);
  class C extends Characteristic {
    constructor() {
      super(name, uuid, {});
    }
  }
  C.UUID = uuid;
  Object.assign(C, members);
  return C;
}

// In hap-nodejs `Characteristic` is at once the base class the plugin subclasses for its own
// characteristics and the namespace holding the standard ones. The double has to be both.
const Char = Characteristic;
Object.assign(Char, {
  Active: defineCharacteristic('Active', { INACTIVE: 0, ACTIVE: 1 }),
  InUse: defineCharacteristic('In Use', { NOT_IN_USE: 0, IN_USE: 1 }),
  RemainingDuration: defineCharacteristic('Remaining Duration'),
  SetDuration: defineCharacteristic('Set Duration'),
  ValveType: defineCharacteristic('Valve Type', { GENERIC_VALVE: 0, IRRIGATION: 1 }),
  IsConfigured: defineCharacteristic('Is Configured', { NOT_CONFIGURED: 0, CONFIGURED: 1 }),
  ServiceLabelIndex: defineCharacteristic('Service Label Index'),
  Name: defineCharacteristic('Name'),
  ConfiguredName: defineCharacteristic('Configured Name'),
  StatusFault: defineCharacteristic('Status Fault', { NO_FAULT: 0, GENERAL_FAULT: 1 }),
  StatusActive: defineCharacteristic('Status Active'),
  ProgramMode: defineCharacteristic('Program Mode', {
    NO_PROGRAM_SCHEDULED: 0, PROGRAM_SCHEDULED: 1, PROGRAM_SCHEDULED_MANUAL_MODE_: 2,
  }),
  On: defineCharacteristic('On'),
  CurrentRelativeHumidity: defineCharacteristic('Current Relative Humidity'),
  CurrentTemperature: defineCharacteristic('Current Temperature'),
  CurrentAmbientLightLevel: defineCharacteristic('Current Ambient Light Level'),
  BatteryLevel: defineCharacteristic('Battery Level'),
  StatusLowBattery: defineCharacteristic('Status Low Battery', { BATTERY_LEVEL_NORMAL: 0, BATTERY_LEVEL_LOW: 1 }),
  ChargingState: defineCharacteristic('Charging State', { NOT_CHARGING: 0, CHARGING: 1, NOT_CHARGEABLE: 2 }),
  Manufacturer: defineCharacteristic('Manufacturer'),
  Model: defineCharacteristic('Model'),
  SerialNumber: defineCharacteristic('Serial Number'),
  FirmwareRevision: defineCharacteristic('Firmware Revision'),
  HardwareRevision: defineCharacteristic('Hardware Revision'),
});

class Service {
  constructor(displayName, UUID, subtype, required, optional) {
    this.displayName = displayName;
    this.UUID = UUID;
    this.subtype = subtype;
    this.characteristics = [];
    this.optionalCharacteristics = optional.slice();
    this.linked = [];
    for (const C of required) {
      this.characteristics.push(new C());
    }
  }

  testCharacteristic(C) {
    return this.characteristics.some((c) => c.UUID === C.UUID);
  }

  getCharacteristic(C) {
    let found = this.characteristics.find((c) => c.UUID === C.UUID);
    if (!found) {
      found = new C();
      this.characteristics.push(found);
    }
    return found;
  }

  updateCharacteristic(C, value) {
    this.getCharacteristic(C).value = value;
    return this;
  }

  addOptionalCharacteristic(C) {
    this.optionalCharacteristics.push(C);
  }

  addLinkedService(s) {
    this.linked.push(s);
  }

  removeLinkedService(s) {
    this.linked = this.linked.filter((x) => x !== s);
  }

  valueOf(C) {
    return this.getCharacteristic(C).value;
  }
}

// Required/optional lists mirror hap-nodejs: Valve declares StatusFault, Switch does not. That
// asymmetry is what _setOptional() exists for, so the double has to reproduce it.
function defineService(name, required, optional) {
  const uuid = hapUuid(`service:${name}`);
  class S extends Service {
    constructor(displayName, subtype) {
      super(displayName || name, uuid, subtype, required, optional);
    }
  }
  S.UUID = uuid;
  return S;
}

const Svc = Service;
Object.assign(Svc, {
  AccessoryInformation: defineService('AccessoryInformation',
    [Char.Manufacturer, Char.Model, Char.SerialNumber, Char.FirmwareRevision],
    [Char.HardwareRevision, Char.Name, Char.ConfiguredName]),
  Valve: defineService('Valve',
    [Char.Active, Char.InUse, Char.ValveType],
    [Char.SetDuration, Char.RemainingDuration, Char.IsConfigured, Char.ServiceLabelIndex,
      Char.StatusFault, Char.Name, Char.ConfiguredName]),
  Switch: defineService('Switch', [Char.On], [Char.Name, Char.ConfiguredName]),
  IrrigationSystem: defineService('IrrigationSystem',
    [Char.Active, Char.ProgramMode, Char.InUse],
    [Char.RemainingDuration, Char.StatusFault, Char.Name, Char.ConfiguredName]),
  HumiditySensor: defineService('HumiditySensor', [Char.CurrentRelativeHumidity],
    [Char.StatusActive, Char.StatusFault, Char.Name, Char.ConfiguredName]),
  TemperatureSensor: defineService('TemperatureSensor', [Char.CurrentTemperature],
    [Char.StatusActive, Char.StatusFault, Char.Name, Char.ConfiguredName]),
  LightSensor: defineService('LightSensor', [Char.CurrentAmbientLightLevel],
    [Char.StatusActive, Char.StatusFault, Char.Name, Char.ConfiguredName]),
  Battery: defineService('Battery', [Char.BatteryLevel, Char.StatusLowBattery, Char.ChargingState],
    [Char.Name, Char.ConfiguredName]),
});

class HapStatusError extends Error {
  constructor(status) {
    super(`HAP status ${status}`);
    this.hapStatus = status;
  }
}

class PlatformAccessory {
  constructor(displayName, UUID, category) {
    this.displayName = displayName;
    this.UUID = UUID;
    this.category = category;
    this.context = {};
    this.services = [new Svc.AccessoryInformation()];
  }

  getService(S) {
    return this.services.find((s) => s.UUID === S.UUID);
  }

  getServiceById(S, subtype) {
    return this.services.find((s) => s.UUID === S.UUID && s.subtype === subtype);
  }

  addService(S, displayName, subtype) {
    const service = new S(displayName, subtype);
    this.services.push(service);
    return service;
  }

  removeService(service) {
    this.services = this.services.filter((s) => s !== service);
  }

  updateDisplayName(name) {
    this.displayName = name;
  }
}

const hap = {
  Service: Svc,
  Characteristic: Char,
  Categories: { SPRINKLER: 28, SWITCH: 8, SENSOR: 10 },
  uuid: { generate: hapUuid },
  HapStatusError,
  HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  Formats: { STRING: 'string' },
  Perms: { PAIRED_READ: 'pr', NOTIFY: 'ev' },
};

/* ------------------------------------------------------------ platform under test ----------- */

const META = {
  time: '2026-08-24T12:24:17',
  token_limit: 2000,
  token_remaining: 1900,
  token_reset: '2026-08-25T00:00:00',
};

const okBody = (data) => ({ status: 'OK', meta: META, data });

const CONTROLLER = {
  name: 'Netro',
  serial: '0011aabbccdd',
  zone_num: 3,
  status: 'ONLINE',
  version: '3.1',
  sw_version: '3.1.0',
  zones: [
    { name: 'Couloirs', ith: 1, enabled: true, smart: 'TIMER' },
    { name: 'Gazon', ith: 2, enabled: true, smart: 'TIMER' },
    { name: 'Goutte à goutte', ith: 3, enabled: true, smart: 'TIMER' },
  ],
};

function build(config, routes, cached = []) {
  const calls = [];
  const registered = [];
  const unregistered = [];
  let launch = null;

  // Only the HTTP layer is swapped; _interpret() still runs, so the Netro error envelope and
  // the quota bookkeeping stay under test.
  const original = NetroApi.prototype._request;
  NetroApi.prototype._request = function request(method, endpoint, opts = {}) {
    const key = (opts.query && opts.query.key) || (opts.body && opts.body.key) || '';
    const quota = this._quotaFor(key);
    // Recorded only past the quota gate, so `calls` counts what actually left the machine.
    if (Date.now() < quota.blockedUntil) {
      return Promise.reject(new NetroApiError('Netro daily quota exhausted', { code: 3 }));
    }
    calls.push({ method, endpoint, body: opts.body || null, query: opts.query || null });
    const route = routes[endpoint];
    if (!route) {
      return Promise.reject(new NetroApiError(`no stub for ${endpoint}`));
    }
    const out = typeof route === 'function' ? route(opts, calls) : route;
    if (out instanceof Error) {
      return Promise.reject(out);
    }
    // A route may answer with a promise the test resolves by hand, which is how a command issued
    // while a request is still in flight can be reproduced deterministically.
    if (out && typeof out.then === 'function') {
      return out.then((late) => this._interpret(late.httpStatus || 200, JSON.stringify(late.payload), endpoint, quota));
    }
    try {
      return Promise.resolve(this._interpret(out.httpStatus || 200, JSON.stringify(out.payload), endpoint, quota));
    } catch (err) {
      return Promise.reject(err);
    }
  };

  const api = {
    hap,
    platformAccessory: PlatformAccessory,
    on: (event, cb) => {
      if (event === 'didFinishLaunching') {
        launch = cb;
      }
    },
    registerPlatformAccessories: (p, n, accs) => registered.push(...accs),
    unregisterPlatformAccessories: (p, n, accs) => unregistered.push(...accs),
    updatePlatformAccessories: () => {},
  };

  const lines = [];
  const rec = (level) => (...args) => lines.push(`${level} ${args[0]}`);
  const log = {
    info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug'), log: rec('info'),
  };

  const platform = new NetroPlatform(log, config, api);
  for (const accessory of cached) {
    platform.configureAccessory(accessory);
  }

  return {
    platform,
    calls,
    registered,
    unregistered,
    lines,
    launch,
    restore: () => { NetroApi.prototype._request = original; },
    endpoints: (name) => calls.filter((c) => c.endpoint === name),
    zoneValve: (index) => platform.zoneHandles.get(CONTROLLER.serial).get(index).valve,
  };
}

async function withPlatform(config, routes, run, cached = []) {
  const ctx = build(config, routes, cached);
  try {
    await run(ctx);
  } finally {
    ctx.platform._shutdown();
    ctx.restore();
  }
}

const baseRoutes = () => ({
  'info.json': () => ({ payload: okBody({ device: CONTROLLER }) }),
  'moistures.json': () => ({ payload: okBody({ moistures: [] }) }),
});

const oneDevice = { platform: 'Netro', devices: [{ serial: CONTROLLER.serial }] };

/* ----------------------------------------------------------------------- commands ----------- */

test('starting a zone sends the zone and its duration, and marks the valve in use', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });

  await withPlatform({ ...oneDevice, defaultDurationMinutes: 5 }, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(3);

    await valve.getCharacteristic(Char.Active).writeFromHomeKit(1);

    const [call] = ctx.endpoints('water.json');
    assert.equal(call.method, 'POST');
    assert.deepEqual(call.body.zones, [3], 'only the zone HomeKit opened may be watered');
    assert.equal(call.body.duration, 5, 'Netro takes minutes, not seconds');
    assert.equal(call.body.key, CONTROLLER.serial);
    assert.equal(valve.valueOf(Char.InUse), 1);
    assert.ok(valve.valueOf(Char.RemainingDuration) > 0);
  });
});

test('a refused start reports a HomeKit error and opens nothing', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({
    httpStatus: 400,
    payload: { status: 'ERROR', meta: META, errors: [{ code: 6, message: 'Invalid parameter' }] },
  });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(3);

    await assert.rejects(
      () => valve.getCharacteristic(Char.Active).writeFromHomeKit(1),
      (err) => err instanceof HapStatusError && err.hapStatus === -70402,
    );
    assert.equal(valve.valueOf(Char.InUse), 0, 'a refused start must not report water flowing');
    assert.equal(valve.valueOf(Char.RemainingDuration), 0);
  });
});

test('a network failure while starting is reported, not swallowed', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => new NetroApiError('Netro API timed out after 10000 ms on water.json');

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(1);
    await assert.rejects(
      () => valve.getCharacteristic(Char.Active).writeFromHomeKit(1),
      (err) => err instanceof HapStatusError,
    );
    assert.equal(valve.valueOf(Char.InUse), 0);
  });
});

test('stopping one zone stops the whole controller, because stop_water is device-wide', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });
  routes['stop_water.json'] = () => ({ payload: okBody({}) });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    await ctx.zoneValve(1).getCharacteristic(Char.Active).writeFromHomeKit(1);
    await ctx.zoneValve(2).getCharacteristic(Char.Active).writeFromHomeKit(1);
    assert.equal(ctx.zoneValve(2).valueOf(Char.InUse), 1);

    await ctx.zoneValve(1).getCharacteristic(Char.Active).writeFromHomeKit(0);

    assert.equal(ctx.endpoints('stop_water.json').length, 1);
    for (const index of [1, 2, 3]) {
      assert.equal(ctx.zoneValve(index).valueOf(Char.Active), 0, `zone ${index} must be reset`);
      assert.equal(ctx.zoneValve(index).valueOf(Char.InUse), 0);
    }
  });
});

// The bug this plugin exists to avoid: HomeKit showing a closed valve while the water runs on.
test('a stop that never succeeds leaves the valve open and raises a HomeKit error', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });
  routes['stop_water.json'] = () => new NetroApiError('Netro API timed out after 10000 ms on stop_water.json');

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(3);
    await valve.getCharacteristic(Char.Active).writeFromHomeKit(1);

    await assert.rejects(
      () => valve.getCharacteristic(Char.Active).writeFromHomeKit(0),
      (err) => err instanceof HapStatusError && err.hapStatus === -70402,
    );

    assert.equal(ctx.endpoints('stop_water.json').length, 3, 'the stop is retried three times');
    assert.equal(valve.valueOf(Char.InUse), 1, 'water may still be running: the valve must stay ON');
    assert.equal(valve.valueOf(Char.Active), 1);
    assert.ok(ctx.lines.some((l) => l.includes('deliberately left')), 'the failure has to be logged');
  });
});

test('the end-of-cycle timer closes the valve without sending stop_water', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });
  routes['stop_water.json'] = () => ({ payload: okBody({}) });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(2);
    await valve.getCharacteristic(Char.Active).writeFromHomeKit(1);

    // Re-arm on an end time already past: the timer floor is 1 s.
    ctx.platform._armEndTimer({ serial: CONTROLLER.serial, label: 'Netro' }, 2, valve, Date.now() - 60000);
    await new Promise((resolve) => setTimeout(resolve, 1300));

    assert.equal(valve.valueOf(Char.Active), 0);
    assert.equal(valve.valueOf(Char.InUse), 0);
    assert.equal(ctx.endpoints('stop_water.json').length, 0,
      'the controller stops on its own; an extra stop_water would cut every other zone');
  });
});

test('suspending watering sends the configured number of days and the switch resets itself', async () => {
  const routes = baseRoutes();
  routes['no_water.json'] = () => ({ payload: okBody({}) });

  await withPlatform({ ...oneDevice, suspendDays: 4 }, routes, async (ctx) => {
    await ctx.platform._runSync();
    const accessory = ctx.registered.find((a) => a.context.kind === 'controller');
    const suspend = accessory.getServiceById(Svc.Switch, 'suspend');

    await suspend.getCharacteristic(Char.On).writeFromHomeKit(true);

    assert.equal(ctx.endpoints('no_water.json')[0].body.days, 4);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(suspend.valueOf(Char.On), false, 'no cancel endpoint exists, so the switch is stateless');
  });
});

test('the controller switch sends set_status 1 and 0', async () => {
  const routes = baseRoutes();
  routes['set_status.json'] = () => ({ payload: okBody({}) });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const accessory = ctx.registered.find((a) => a.context.kind === 'controller');
    const power = accessory.getServiceById(Svc.Switch, 'enabled');

    await power.getCharacteristic(Char.On).writeFromHomeKit(false);
    await power.getCharacteristic(Char.On).writeFromHomeKit(true);

    assert.deepEqual(ctx.endpoints('set_status.json').map((c) => c.body.status), [0, 1]);
  });
});

/* ------------------------------------------------------------------- pruning ---------------- */

test('a device that cannot be reached never unregisters anything', async () => {
  const routes = {
    'info.json': () => new NetroApiError('Netro API timed out after 10000 ms on info.json'),
    'sensor_data.json': () => new NetroApiError('Netro API timed out after 10000 ms on sensor_data.json'),
  };
  const cached = new PlatformAccessory('Goutte à goutte', hapUuid(`netro-${CONTROLLER.serial}-zone-3`), 28);
  cached.context.deviceSerial = CONTROLLER.serial;

  await withPlatform(oneDevice, routes, async (ctx) => {
    for (let pass = 0; pass < 4; pass += 1) {
      await ctx.platform._runSync();
    }
    assert.equal(ctx.unregistered.length, 0,
      'an unanswered call is not evidence that the zones are gone');
  }, [cached]);
});

// homebridge-netro 1.2.2 stored no serial on the Whisperer accessory, so nothing tracks it and
// an empty measurement window used to make the prune treat it as a leftover and unpair it.
test('a Whisperer paired before 2.0.0 survives an empty measurement window', async () => {
  const serial = 'w0000000abcd';
  const uuid = hapUuid(`netro-${serial}-sensor`);
  const cached = new PlatformAccessory('Whisperer', uuid, 10);

  const routes = { 'sensor_data.json': () => ({ payload: okBody({ sensor_data: [] }) }) };

  await withPlatform({ platform: 'Netro', devices: [{ serial, type: 'sensor' }] }, routes, async (ctx) => {
    for (let pass = 0; pass < 4; pass += 1) {
      await ctx.platform._runSync();
    }
    assert.equal(ctx.unregistered.length, 0, 'the paired Whisperer must keep its HomeKit identity');
  }, [cached]);
});

test('a zone filter that matches nothing publishes nothing and removes nothing', async () => {
  const cached = new PlatformAccessory('Goutte à goutte', hapUuid(`netro-${CONTROLLER.serial}-zone-3`), 28);
  cached.context.deviceSerial = CONTROLLER.serial;

  await withPlatform(
    { platform: 'Netro', devices: [{ serial: CONTROLLER.serial, includeZones: [99] }] },
    baseRoutes(),
    async (ctx) => {
      for (let pass = 0; pass < 3; pass += 1) {
        await ctx.platform._runSync();
      }
      assert.equal(ctx.unregistered.length, 0);
      assert.ok(ctx.lines.some((l) => l.includes('matches none of the')));
    },
    [cached],
  );
});

/* --------------------------------------------------------------------- quota ---------------- */

test('a failing soil-moisture endpoint is not retried on every poll', async () => {
  const routes = baseRoutes();
  routes['moistures.json'] = () => new NetroApiError('Netro error 6 on moistures.json: invalid parameter', { code: 6 });

  await withPlatform(oneDevice, routes, async (ctx) => {
    for (let pass = 0; pass < 5; pass += 1) {
      await ctx.platform._runSync();
    }
    assert.equal(ctx.endpoints('moistures.json').length, 1,
      'the 6 h backoff has to apply to failures too, or the daily quota burns down');
    assert.equal(ctx.endpoints('info.json').length, 5);
  });
});

test('an exhausted quota suspends further calls instead of hammering the API', async () => {
  const routes = {
    'info.json': () => ({
      httpStatus: 400,
      payload: {
        status: 'ERROR',
        meta: { ...META, token_remaining: 0 },
        errors: [{ code: 3, message: 'Exceed daily limit' }],
      },
    }),
  };

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    await ctx.platform._runSync();
    assert.equal(ctx.endpoints('info.json').length, 1,
      'once error 3 is seen no further call may leave until the quota resets');
    assert.ok(ctx.platform.netro.blockedUntilAll() > Date.now());
  });
});

/* ------------------------------------------------------------------- grouped ---------------- */

test('the grouped irrigation system reports in use while one of its valves is open', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });
  routes['stop_water.json'] = () => ({ payload: okBody({}) });

  await withPlatform({ ...oneDevice, layout: 'grouped' }, routes, async (ctx) => {
    await ctx.platform._runSync();
    const accessory = ctx.registered.find((a) => a.context.kind === 'irrigation');
    const system = accessory.getService(Svc.IrrigationSystem);
    assert.equal(system.valueOf(Char.InUse), 0);

    await ctx.zoneValve(3).getCharacteristic(Char.Active).writeFromHomeKit(1);
    assert.equal(system.valueOf(Char.InUse), 1);

    await ctx.zoneValve(3).getCharacteristic(Char.Active).writeFromHomeKit(0);
    assert.equal(system.valueOf(Char.InUse), 0);
  });
});

test('switching to the grouped layout keeps the accessories paired under the legacy one', async () => {
  const uuid = hapUuid(`netro-${CONTROLLER.serial}-zone-3`);
  const cached = new PlatformAccessory('Goutte à goutte', uuid, 28);
  cached.context.deviceSerial = CONTROLLER.serial;
  cached.context.layout = 'legacy';

  await withPlatform({ ...oneDevice, layout: 'grouped' }, baseRoutes(), async (ctx) => {
    for (let pass = 0; pass < 3; pass += 1) {
      await ctx.platform._runSync();
    }
    assert.equal(ctx.unregistered.length, 0, 'going back to "legacy" has to restore a paired accessory');
  }, [cached]);
});

/* --------------------------------------------------------------------- transport ------------ */

// Measured against the real API: the error envelope travels with an HTTP 400, so the body has to
// be read before the status code or the Netro error code is lost.
test('the Netro error envelope is read even though it arrives with an HTTP 400', () => {
  const api = new NetroApi({ log: { info() {}, warn() {}, error() {}, debug() {} } });
  const quota = api._quotaFor('k');
  const raw = JSON.stringify({ status: 'ERROR', meta: META, errors: [{ code: 1, message: 'Invalid key' }] });

  assert.throws(() => api._interpret(400, raw, 'info.json', quota), (err) => {
    assert.equal(err.code, 1);
    assert.equal(err.httpStatus, 400);
    assert.match(err.message, /Invalid key/);
    return true;
  });
  assert.equal(quota.limit, 2000, 'the quota block of an error response still counts');
});

test('an invalid key advertising token_limit 0 is not mistaken for an exhausted quota', () => {
  const api = new NetroApi({ log: { info() {}, warn() {}, error() {}, debug() {} } });
  const quota = api._quotaFor('k');
  const raw = JSON.stringify({
    status: 'ERROR',
    meta: { token_limit: 0, token_remaining: 0 },
    errors: [{ code: 1, message: 'Invalid key' }],
  });

  assert.throws(() => api._interpret(400, raw, 'info.json', quota));
  assert.equal(quota.limit, null);
  assert.equal(quota.blockedUntil, 0, 'a wrong key must not suspend the device for the day');
});

test('a body that is not JSON is reported as such instead of crashing', () => {
  const api = new NetroApi({ log: { info() {}, warn() {}, error() {}, debug() {} } });
  const quota = api._quotaFor('k');
  assert.throws(() => api._interpret(502, '<html>Bad Gateway</html>', 'info.json', quota), /HTTP 502/);
  assert.throws(() => api._interpret(200, 'not json', 'info.json', quota), /Invalid JSON/);
});

/* ------------------------------------------------- watering safety, added after review ------ */

// Independent copy of util.localDateString, so the plugin cannot agree with the test by sharing
// the same helper.
function dayString(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function netroTime(offsetMs) {
  return new Date(Date.now() + offsetMs).toISOString().slice(0, 19);
}

// A cycle started at 23:50 carries yesterday's local_date. Netro filters schedules.json on that
// date, so a window covering only today answers "nothing is running" while the water still is —
// and the plugin would close the valve in HomeKit and cancel its own end-of-cycle timer.
test('a cycle that started before midnight is still seen as running after midnight', async () => {
  const routes = baseRoutes();
  routes['info.json'] = () => ({ payload: okBody({ device: { ...CONTROLLER, status: 'WATERING' } }) });

  const running = {
    id: 7, zone: 2, status: 'EXECUTING', source: 'FIX',
    local_date: dayString(-1), end_time: netroTime(10 * 60000),
  };
  // Reproduces the date filter of the real endpoint.
  routes['schedules.json'] = ({ query }) => ({
    payload: okBody({
      schedules: query.start_date <= running.local_date && running.local_date <= query.end_date
        ? [running]
        : [],
    }),
  });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(2);
    assert.equal(valve.valueOf(Char.InUse), 1,
      'the water is still running: HomeKit must not be told the valve is closed');
    assert.equal(valve.valueOf(Char.Active), 1);
    assert.ok(valve.valueOf(Char.RemainingDuration) > 0, 'the remaining duration has to survive midnight');
  });
});

// stop_water.json takes no zone: it cuts the whole controller. A scene that switches several
// zone tiles off, or a second tap on a tile already off, used to stop the zones that were running.
test('switching off a valve HomeKit already shows as closed does not cut the running zones', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });
  routes['stop_water.json'] = () => ({ payload: okBody({}) });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    await ctx.zoneValve(2).getCharacteristic(Char.Active).writeFromHomeKit(1);
    assert.equal(ctx.zoneValve(2).valueOf(Char.InUse), 1);

    await ctx.zoneValve(1).getCharacteristic(Char.Active).writeFromHomeKit(0);

    assert.equal(ctx.endpoints('stop_water.json').length, 0,
      'a zone that is already closed must not send a device-wide stop');
    assert.equal(ctx.zoneValve(2).valueOf(Char.InUse), 1, 'the zone that really is watering keeps running');
    assert.equal(ctx.zoneValve(2).valueOf(Char.Active), 1);
  });
});

// A poll holds an open request for up to 10 s. A zone opened from the Home app during that window
// was wiped out by the answer that came back: water.json had succeeded, so the water was running,
// yet the valve went back to closed in HomeKit and the end-of-cycle timer was cancelled.
test('a zone opened while a poll is in flight is not closed again by that poll', async () => {
  const routes = baseRoutes();
  routes['info.json'] = () => ({ payload: okBody({ device: { ...CONTROLLER, status: 'WATERING' } }) });
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });

  let releaseSchedules = null;
  let pending = Promise.resolve({ payload: okBody({ schedules: [] }) });
  routes['schedules.json'] = () => pending;

  await withPlatform({ ...oneDevice, defaultDurationMinutes: 30 }, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(1);

    pending = new Promise((resolve) => { releaseSchedules = resolve; });
    const inFlight = ctx.platform._runSync();
    await new Promise((resolve) => setImmediate(resolve));

    await valve.getCharacteristic(Char.Active).writeFromHomeKit(1);
    assert.equal(valve.valueOf(Char.InUse), 1, 'the start itself has to open the valve');

    // The schedule the API finally returns was captured before the command was sent.
    releaseSchedules({ payload: okBody({ schedules: [] }) });
    await inFlight;

    assert.equal(valve.valueOf(Char.InUse), 1,
      'water.json succeeded: a stale schedule must not report the valve as closed');
    assert.equal(valve.valueOf(Char.Active), 1);
    assert.ok(valve.valueOf(Char.RemainingDuration) > 0);
    assert.ok(ctx.platform.wateringTimers.has(`${CONTROLLER.serial}:1`),
      'the end-of-cycle timer must survive, or nothing will ever close the valve');
  });
});

// The same race, but the answer takes longer to come back than the 5 s grace window — the request
// timeout allows 10 s. Only a comparison against the command that was issued can still tell that
// the schedule is stale; a time window cannot.
test('a schedule answered after the grace window has expired is still treated as stale', async () => {
  const routes = baseRoutes();
  routes['info.json'] = () => ({ payload: okBody({ device: { ...CONTROLLER, status: 'WATERING' } }) });
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });

  let releaseSchedules = null;
  let pending = Promise.resolve({ payload: okBody({ schedules: [] }) });
  routes['schedules.json'] = () => pending;

  await withPlatform({ ...oneDevice, defaultDurationMinutes: 30 }, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(1);

    pending = new Promise((resolve) => { releaseSchedules = resolve; });
    const inFlight = ctx.platform._runSync();
    await new Promise((resolve) => setImmediate(resolve));

    await valve.getCharacteristic(Char.Active).writeFromHomeKit(1);

    // Stands in for a slow answer: the grace window is over by the time the schedule lands.
    ctx.platform._stateFor(CONTROLLER.serial).graceUntil = 0;
    releaseSchedules({ payload: okBody({ schedules: [] }) });
    await inFlight;

    assert.equal(valve.valueOf(Char.InUse), 1,
      'the answer predates the command whatever the request took: it must not close the valve');
    assert.ok(ctx.platform.wateringTimers.has(`${CONTROLLER.serial}:1`));
  });
});

// The worst defect this plugin can produce is unregistering a paired valve: the Home app loses its
// room, its name, its scenes and its automations, and nothing brings them back. A zone list that
// contradicts the zone count the same payload announces is an incomplete answer, not a removal.
test('an incomplete zone list never unregisters a paired valve', async () => {
  const cached = new PlatformAccessory('Goutte à goutte', hapUuid(`netro-${CONTROLLER.serial}-zone-3`), 28);
  cached.context.deviceSerial = CONTROLLER.serial;
  cached.context.zoneIndex = 3;
  cached.context.layout = 'legacy';

  const routes = baseRoutes();
  // zone_num still says 3 while only two zones are served.
  routes['info.json'] = () => ({
    payload: okBody({ device: { ...CONTROLLER, zones: CONTROLLER.zones.slice(0, 2) } }),
  });

  await withPlatform(oneDevice, routes, async (ctx) => {
    for (let pass = 0; pass < 4; pass += 1) {
      await ctx.platform._runSync();
    }
    assert.equal(ctx.unregistered.length, 0, 'a truncated answer must never cost a pairing');
    assert.ok(ctx.lines.some((l) => l.includes('the answer is incomplete')));
  }, [cached]);
});

test('a zone list that comes back empty never unregisters a paired valve either', async () => {
  const cached = new PlatformAccessory('Goutte à goutte', hapUuid(`netro-${CONTROLLER.serial}-zone-3`), 28);
  cached.context.deviceSerial = CONTROLLER.serial;
  cached.context.zoneIndex = 3;
  cached.context.layout = 'legacy';

  const routes = baseRoutes();
  routes['info.json'] = () => ({ payload: okBody({ device: { ...CONTROLLER, zones: [] } }) });

  await withPlatform(oneDevice, routes, async (ctx) => {
    for (let pass = 0; pass < 4; pass += 1) {
      await ctx.platform._runSync();
    }
    assert.equal(ctx.unregistered.length, 0);
  }, [cached]);
});

/* --------------------------------------------- findings from the outside review -------------- */

// homebridge-netro 1.2.2 interpolated this field exactly as it arrived. Passing it through
// parseInt first would rewrite "03" as "3", build a different UUID and unpair the valve.
test('a zone index that is not in canonical form keeps the identifier 1.2.2 published', async () => {
  const routes = baseRoutes();
  routes['info.json'] = () => ({
    payload: okBody({
      device: { ...CONTROLLER, zone_num: 1, zones: [{ name: 'Couloirs', ith: '03', enabled: true, smart: 'TIMER' }] },
    }),
  });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const uuids = ctx.registered.map((a) => a.UUID);
    assert.ok(uuids.includes(hapUuid(`netro-${CONTROLLER.serial}-zone-03`)),
      'the seed has to keep the raw form, exactly as the published version wrote it');
    assert.ok(!uuids.includes(hapUuid(`netro-${CONTROLLER.serial}-zone-3`)));
  });
});

test('an unusual zone identity suspends pruning instead of unregistering a paired valve', async () => {
  const cached = new PlatformAccessory('Goutte à goutte', hapUuid(`netro-${CONTROLLER.serial}-zone-3`), 28);
  cached.context.deviceSerial = CONTROLLER.serial;
  cached.context.zoneIndex = 3;
  cached.context.layout = 'legacy';

  const routes = baseRoutes();
  // Zone 3 arrives without ith, described by a field that yields a different identity.
  routes['info.json'] = () => ({
    payload: okBody({
      device: {
        ...CONTROLLER,
        zones: [CONTROLLER.zones[0], CONTROLLER.zones[1], { name: 'Goutte à goutte', index: 917, enabled: true }],
      },
    }),
  });

  await withPlatform(oneDevice, routes, async (ctx) => {
    for (let pass = 0; pass < 4; pass += 1) {
      await ctx.platform._runSync();
    }
    assert.equal(ctx.unregistered.length, 0, 'an identity anomaly is not evidence that the zone has gone');
  }, [cached]);
});

// A serial mistyped in the settings is indistinguishable from a device the user removed, and the
// punishment used to be permanent: room, name, scenes and automations gone two polls later.
test('a serial that is absent from the configuration never unregisters its accessories', async () => {
  const cached = new PlatformAccessory('Goutte à goutte', hapUuid(`netro-${CONTROLLER.serial}-zone-3`), 28);
  cached.context.deviceSerial = CONTROLLER.serial;
  cached.context.layout = 'legacy';

  const routes = baseRoutes();
  routes['info.json'] = () => ({ payload: okBody({ device: { ...CONTROLLER, serial: 'ffffffffffff' } }) });

  await withPlatform({ platform: 'Netro', devices: [{ serial: 'ffffffffffff' }] }, routes, async (ctx) => {
    for (let pass = 0; pass < 4; pass += 1) {
      await ctx.platform._runSync();
    }
    assert.equal(ctx.unregistered.length, 0, 'a configuration mistake must not destroy a pairing');
    assert.ok(ctx.lines.some((l) => l.includes('not in the configuration')));
  }, [cached]);
});

// "The controller is watering" and "no zone is executing" cannot both be true. Believing the
// second used to close every valve while the water ran.
test('a controller that reports WATERING with no executing zone does not close the valves', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });
  let status = 'ONLINE';
  routes['info.json'] = () => ({ payload: okBody({ device: { ...CONTROLLER, status } }) });
  routes['schedules.json'] = () => ({ payload: okBody({ schedules: [] }) });

  await withPlatform({ ...oneDevice, defaultDurationMinutes: 30 }, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(3);
    await valve.getCharacteristic(Char.Active).writeFromHomeKit(1);

    status = 'WATERING';
    ctx.platform._stateFor(CONTROLLER.serial).graceUntil = 0;
    await ctx.platform._runSync();

    assert.notEqual(valve.valueOf(Char.InUse), 0, 'a contradiction must never read as "the valve is shut"');
    assert.ok(valve.valueOf(Char.InUse) instanceof Error, 'it is reported as unresolved, not as closed');
    assert.ok(ctx.platform.wateringTimers.has(`${CONTROLLER.serial}:3`),
      'the end-of-cycle timer is the last thing that will close this valve — it must survive');
    assert.ok(ctx.lines.some((l) => l.includes('no zone is listed as executing')));
  });
});

// An executing schedule with no readable end_time used to be given sixty seconds, so a half-hour
// cycle showed as finished after one minute.
test('an executing schedule without a usable end time does not close the valve after a minute', async () => {
  const routes = baseRoutes();
  routes['info.json'] = () => ({ payload: okBody({ device: { ...CONTROLLER, status: 'WATERING' } }) });
  routes['schedules.json'] = () => ({
    payload: okBody({ schedules: [{ id: 5, zone: 2, status: 'EXECUTING', source: 'FIX', end_time: null }] }),
  });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(2);
    assert.equal(valve.valueOf(Char.InUse), 1);
    assert.ok(valve.valueOf(Char.RemainingDuration) > 60,
      'an invented one-minute deadline would close a running cycle almost immediately');
  });
});

// The switch is momentary: it stands for an action, never for a state. Homebridge restores the
// cached value, so a process that stopped just after a suspension used to come back with it on.
test('the No Watering switch always comes back off', async () => {
  const uuid = hapUuid(`netro-${CONTROLLER.serial}-controller`);
  const cached = new PlatformAccessory('Netro', uuid, 8);
  cached.context.deviceSerial = CONTROLLER.serial;
  cached.context.layout = 'legacy';
  const suspend = cached.addService(Svc.Switch, 'Netro No Watering', 'suspend');
  suspend.updateCharacteristic(Char.On, true);

  await withPlatform(oneDevice, baseRoutes(), async (ctx) => {
    await ctx.platform._runSync();
    assert.equal(suspend.valueOf(Char.On), false, 'a restored "on" would claim a suspension nobody can cancel');
  }, [cached]);
});

// The accessory cache lives on disk. One failed write used to throw out of the pass, and because
// the next poll is armed at the end of that pass, the plugin stopped polling for good.
test('a failure to write the accessory cache does not stop the polling loop', async () => {
  await withPlatform(oneDevice, baseRoutes(), async (ctx) => {
    ctx.platform.api.updatePlatformAccessories = () => { throw new Error('ENOSPC: no space left on device'); };

    await ctx.platform._runSync();

    assert.ok(ctx.platform.syncTimer, 'the next pass has to be armed whatever happened during this one');
    assert.ok(ctx.platform.dirty.size > 0, 'what could not be written is kept for the next attempt');
  });
});

// water.json answered OK, so the controller accepted the cycle. A malformed entry in that answer
// is a local decoding problem: reporting it as a refusal shows a closed valve while water flows.
test('a malformed schedule in an accepted start is not reported as a refusal', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [null] }) });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(1);

    await valve.getCharacteristic(Char.Active).writeFromHomeKit(1);

    assert.equal(valve.valueOf(Char.InUse), 1, 'the controller accepted: the valve is open');
    assert.ok(ctx.platform.wateringTimers.has(`${CONTROLLER.serial}:1`));
  });
});

// The retry loop must cover the call and nothing else: a HomeKit update throwing after an accepted
// stop used to send a second device-wide stop, which cuts a cycle started in between.
test('a HomeKit failure after an accepted stop does not send a second device-wide stop', async () => {
  const routes = baseRoutes();
  routes['water.json'] = () => ({ payload: okBody({ schedules: [] }) });
  routes['stop_water.json'] = () => ({ payload: okBody({}) });

  await withPlatform(oneDevice, routes, async (ctx) => {
    await ctx.platform._runSync();
    const valve = ctx.zoneValve(1);
    await valve.getCharacteristic(Char.Active).writeFromHomeKit(1);

    ctx.zoneValve(2).updateCharacteristic = () => { throw new Error('HAP write failed'); };

    await assert.rejects(() => valve.getCharacteristic(Char.Active).writeFromHomeKit(0));
    assert.equal(ctx.endpoints('stop_water.json').length, 1,
      'the water was already stopped: repeating the order would cut whatever started since');
  });
});
