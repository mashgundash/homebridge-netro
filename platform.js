'use strict';

const { NetroApi, NetroApiError } = require('./lib/api');
const { buildCharacteristics } = require('./lib/characteristics');
const util = require('./lib/util');
const { uuidSeeds } = require('./lib/uuid-seeds');
const { version: PLUGIN_VERSION } = require('./package.json');

const PLUGIN_NAME = 'homebridge-netro';
const PLATFORM_NAME = 'Netro';

const MIN_POLL_SECONDS = 300;
const MAX_POLL_SECONDS = 3600;
const DEFAULT_POLL_SECONDS = 600;
const DEGRADED_POLL_SECONDS = 900;
const RETRY_BACKOFF_MS = [5000, 10000, 30000, 60000, 900000];
const PRUNE_CONFIRMATIONS = 2;
// The Netro API keeps returning the previous state for about four seconds after a command.
const COMMAND_GRACE_MS = 5000;
const MIN_DURATION_SECONDS = 60;
const MAX_DURATION_SECONDS = 3600;
const DEFAULT_DURATION_SECONDS = 300;
const MOISTURE_REFRESH_MS = 6 * 3600 * 1000;
const MOISTURE_RETRY_MS = 30 * 60 * 1000;
const SENSOR_STALE_MS = 3 * 3600 * 1000;
const MIN_LUX = 0.0001;
const MAX_LUX = 100000;
const STOP_ATTEMPTS = 3;
// Well inside the 32-bit setTimeout range; longer cycles simply re-arm.
const MAX_TIMER_MS = 6 * 3600 * 1000;
// SLEEPING is the normal idle state of a battery-powered Pixie, not a disabled controller:
// set_status.json only ever moves a device between STANDBY (0) and ONLINE (1).
const ENABLED_STATUSES = new Set(['ONLINE', 'WATERING', 'SETUP', 'SLEEPING']);
const OFFLINE_STATUSES = new Set(['OFFLINE', 'POWEROFF']);

// Deliberately not unref'd: this only runs between two attempts at confirming that watering
// has actually stopped, and the process must not be able to exit in the middle of that.
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

class NetroPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.hap = api.hap;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.Custom = buildCharacteristics(api.hap);

    this.accessories = [];
    this.byUuid = new Map();
    this.deviceAccessories = new Map();
    this.zoneHandles = new Map();
    this.deviceStates = new Map();
    this.wateringEnds = new Map();
    this.wateringTimers = new Map();
    this.missCount = new Map();
    this.orphansLogged = new Set();
    this.commandChains = new Map();
    this.dirty = new Set();
    this.stopped = false;
    this.syncTimer = null;
    this.retryAttempt = 0;

    this.autoPrune = this.config.autoPruneAccessories !== false;
    this.layout = this._readLayout();
    this.pollIntervalSeconds = this._readPollInterval();
    this.defaultDurationSec = this._readDuration(this.config.defaultDurationMinutes, DEFAULT_DURATION_SECONDS);
    this.suspendDays = this._readSuspendDays();
    this.devices = this._readDevices();

    // The Settings UI hides the account key when V1 is selected but keeps its value in
    // config.json, so the key has to be tied to the version actually in use: sending an
    // account key to a V1 endpoint makes every call fail with "Invalid key".
    const apiVersion = this._readApiVersion();
    this.netro = new NetroApi({
      log: this.log,
      apiVersion,
      apiKey: apiVersion === 'v2' ? this._readApiKey() : null,
    });

    this.log.info('[Init] %s v%s — %d device(s) configured, layout "%s", polling every %d s.',
      PLUGIN_NAME, PLUGIN_VERSION, this.devices.length, this.layout, this.pollIntervalSeconds);

    if (this.devices.length === 0) {
      this.log.warn('[Init] No Netro device configured — the plugin stays idle. Add one in the Homebridge settings.');
    }

    api.on('didFinishLaunching', () => {
      if (this.devices.length === 0) {
        // Restored accessories would otherwise sit in the Home app with no handler and no update,
        // looking operable while nothing is behind them.
        this._pruneOrphans();
        return;
      }
      this._runSync().catch((err) => this.log.error('[Sync] Unexpected failure: %s', err && err.stack ? err.stack : err));
    });

    api.on('shutdown', () => this._shutdown());
  }

  _readLayout() {
    const raw = String(this.config.layout || 'legacy').trim().toLowerCase();
    if (raw !== 'legacy' && raw !== 'grouped') {
      this.log.warn('[Config] Unknown layout "%s" — falling back to "legacy".', raw);
      return 'legacy';
    }
    if (raw === 'grouped') {
      this.log.warn('[Config] Layout "grouped" publishes one irrigation accessory per controller. '
        + 'It uses different HomeKit identifiers than "legacy": the grouped accessory has to be added to the Home app, '
        + 'and the per-zone accessories are kept untouched so that switching back to "legacy" restores them.');
    }
    return raw;
  }

  _readPollInterval() {
    const raw = util.toFiniteNumber(this.config.pollInterval);
    if (raw === null || raw <= 0) {
      return DEFAULT_POLL_SECONDS;
    }
    const clamped = util.clamp(Math.round(raw), MIN_POLL_SECONDS, MAX_POLL_SECONDS);
    if (clamped !== Math.round(raw)) {
      this.log.warn('[Config] Polling interval %s s is out of range and was adjusted to %d s. '
        + 'Netro allows 2000 API calls per device per day.', raw, clamped);
    }
    return clamped;
  }

  _readDuration(minutes, fallbackSeconds) {
    const raw = util.toFiniteNumber(minutes);
    if (raw === null || raw <= 0) {
      return fallbackSeconds;
    }
    const seconds = Math.round(raw * 60);
    const clamped = util.clamp(seconds, MIN_DURATION_SECONDS, MAX_DURATION_SECONDS);
    if (clamped !== seconds) {
      this.log.warn('[Config] Watering duration %s min is out of range and was adjusted to %d min '
        + '(HomeKit caps a valve duration at 60 minutes).', raw, Math.round(clamped / 60));
    }
    return clamped;
  }

  _readSuspendDays() {
    const raw = util.toInt(this.config.suspendDays);
    if (raw === null || raw < 1) {
      return 1;
    }
    return util.clamp(raw, 1, 100);
  }

  _readApiVersion() {
    const raw = String(this.config.apiVersion || 'v1').trim().toLowerCase();
    if (raw !== 'v1' && raw !== 'v2') {
      this.log.warn('[Config] Unknown API version "%s" — falling back to "v1".', raw);
      return 'v1';
    }
    if (raw === 'v2' && !this._readApiKey()) {
      this.log.error('[Config] API version v2 requires an account API key. Falling back to v1.');
      return 'v1';
    }
    // In v2 the account key replaces the serial in every request, so two configured devices send
    // byte-identical commands and nothing says which garden gets watered. One device only.
    if (raw === 'v2' && this.devices.length > 1) {
      this.log.error('[Config] API version v2 sends the account key instead of the device serial, '
        + 'so it cannot tell %d configured devices apart — a watering command would be ambiguous. '
        + 'Falling back to v1, which authenticates per device.', this.devices.length);
      return 'v1';
    }
    return raw;
  }

  _readApiKey() {
    const raw = String(this.config.apiKey || '').trim();
    return raw.length > 0 ? raw : null;
  }

  _readDevices() {
    const raw = Array.isArray(this.config.devices) ? this.config.devices : [];
    const devices = [];
    const seen = new Set();

    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }

      const serial = String(entry.serial == null ? '' : entry.serial).trim();
      if (serial.length === 0) {
        this.log.error('[Config] A device entry has no serial number and is ignored.');
        continue;
      }
      if (seen.has(serial)) {
        this.log.error('[Config] Serial %s is listed twice — only the first entry is used.', util.maskSerial(serial));
        continue;
      }
      seen.add(serial);

      const customName = String(entry.name == null ? '' : entry.name).trim() || null;
      const label = customName || `Netro ${util.maskSerial(serial)}`;

      let configuredType = String(entry.type || 'auto').trim().toLowerCase();
      if (configuredType === 'lamp') {
        this.log.warn('[Config] %s: device type "lamp" (Lapland S1) is not supported — the Netro public API '
          + 'exposes no lamp endpoint in v1 nor v2. Falling back to automatic detection.', label);
        configuredType = 'auto';
      }
      if (!['auto', 'controller', 'sensor'].includes(configuredType)) {
        this.log.warn('[Config] %s: unknown device type "%s" — falling back to automatic detection.', label, configuredType);
        configuredType = 'auto';
      }

      let includeZones = null;
      let invalid = false;
      if (Array.isArray(entry.includeZones) && entry.includeZones.length > 0) {
        const parsed = entry.includeZones.map(util.toInt).filter((n) => n !== null);
        if (parsed.length === 0) {
          this.log.error('[Config] %s: none of the values in "Expose only these zones" is a zone number (%j). '
            + 'The device is skipped rather than silently exposing every zone.', label, entry.includeZones);
          invalid = true;
        } else {
          includeZones = new Set(parsed);
        }
      }

      devices.push({
        serial,
        label,
        customName,
        configuredType,
        includeZones,
        invalid,
        defaultDurationSec: this._readDuration(entry.defaultDurationMinutes, this.defaultDurationSec),
      });
    }

    return devices;
  }

  configureAccessory(accessory) {
    this._register(accessory);
    const serial = accessory.context ? accessory.context.deviceSerial : null;
    if (serial) {
      this._track(serial, accessory);
    }
    this.log.info('[Cache] Restored "%s" (UUID %s).', accessory.displayName, accessory.UUID);
  }

  _register(accessory) {
    if (!this.byUuid.has(accessory.UUID)) {
      this.accessories.push(accessory);
      this.byUuid.set(accessory.UUID, accessory);
    }
  }

  _track(serial, accessory) {
    let set = this.deviceAccessories.get(serial);
    if (!set) {
      set = new Set();
      this.deviceAccessories.set(serial, set);
    }
    set.add(accessory);
  }

  _ensureAccessory(uuid, name, category, layout) {
    let accessory = this.byUuid.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid, category);
      accessory.context.layout = layout;
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this._register(accessory);
      this.log.info('[Add] Created "%s" (UUID %s).', name, uuid);
    }
    this._setContext(accessory, 'layout', layout);
    return accessory;
  }

  _setContext(accessory, key, value) {
    if (accessory.context[key] === value) {
      return;
    }
    accessory.context[key] = value;
    this.dirty.add(accessory);
  }

  _rename(accessory, name) {
    if (accessory.displayName === name) {
      return;
    }
    const previous = accessory.displayName;
    if (typeof accessory.updateDisplayName === 'function') {
      accessory.updateDisplayName(name);
    } else {
      accessory.displayName = name;
    }
    this.dirty.add(accessory);
    this.log.info('[Rename] "%s" is now "%s".', previous, name);
  }

  _unregister(accessory, reason) {
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.byUuid.delete(accessory.UUID);
    this.accessories = this.accessories.filter((a) => a !== accessory);
    for (const set of this.deviceAccessories.values()) {
      set.delete(accessory);
    }
    this.missCount.delete(accessory.UUID);
    this.dirty.delete(accessory);
    this._forgetWatering(accessory);
    this.log.warn('[Prune] Removed "%s" — %s.', accessory.displayName, reason);
  }

  // Cleared only once the write went through, so a cache that could not be persisted is retried
  // on the next pass instead of being forgotten.
  // A timer left behind fires on a service nobody can see any more, and its key keeps the zone
  // marked as watering for the rest of the process.
  _forgetWatering(accessory) {
    const context = accessory.context || {};
    const serial = context.deviceSerial;
    if (!serial) {
      return;
    }
    const prefix = context.zoneIndex != null ? `${serial}:${context.zoneIndex}` : `${serial}:`;
    for (const key of [...this.wateringTimers.keys()]) {
      if (key === prefix || key.startsWith(prefix)) {
        clearTimeout(this.wateringTimers.get(key));
        this.wateringTimers.delete(key);
      }
    }
    for (const key of [...this.wateringEnds.keys()]) {
      if (key === prefix || key.startsWith(prefix)) {
        this.wateringEnds.delete(key);
      }
    }
  }

  _flushDirty() {
    if (this.dirty.size === 0) {
      return;
    }
    const pending = [...this.dirty];
    this.api.updatePlatformAccessories(pending);
    this.dirty.clear();
  }

  // Writing a characteristic a service does not declare makes hap-nodejs add it and print a
  // warning on every start, so anything optional is written only where it is actually allowed.
  _setOptional(service, characteristic, value) {
    const declared = service.testCharacteristic(characteristic)
      || service.optionalCharacteristics.some((c) => c.UUID === characteristic.UUID);
    if (!declared) {
      return;
    }
    service.updateCharacteristic(characteristic, value);
  }

  _setCustom(service, characteristic, value) {
    if (!service.optionalCharacteristics.some((c) => c.UUID === characteristic.UUID)) {
      service.addOptionalCharacteristic(characteristic);
    }
    service.updateCharacteristic(characteristic, value);
  }

  // Used when the device answered but told us nothing actionable: everything already published
  // is declared as still wanted, so no accessory can be pruned on the strength of a blank answer.
  _keepExisting(serial) {
    const tracked = this.deviceAccessories.get(serial);
    return new Set(tracked ? [...tracked].map((a) => a.UUID) : []);
  }

  _stateFor(serial) {
    let state = this.deviceStates.get(serial);
    if (!state) {
      state = {
        kind: null,
        status: 'UNKNOWN',
        faultReason: null,
        lastError: null,
        graceUntil: 0,
        commandSeq: 0,
        prunable: true,
        moistureAt: 0,
        moisture: new Map(),
        sensorLogged: false,
      };
      this.deviceStates.set(serial, state);
    }
    return state;
  }

  // stop_water is device-wide and every write changes the same valves, so two commands sent to one
  // controller must not overlap: their answers can come back in the opposite order to the actions,
  // and the loser then describes a state that is no longer true.
  _serialize(serial, run) {
    const previous = this.commandChains.get(serial) || Promise.resolve();
    const next = previous.then(run, run);
    this.commandChains.set(serial, next.then(() => {}, () => {}));
    return next;
  }

  // A command makes every answer still in flight obsolete: it was produced before the valve moved.
  // graceUntil skips the passes that start just after; the counter is what lets an answer that
  // comes back later be recognised as stale, however long the request took.
  _markCommand(serial) {
    const state = this._stateFor(serial);
    state.graceUntil = Date.now() + COMMAND_GRACE_MS;
    state.commandSeq += 1;
  }

  // The next pass is armed in a finally: whatever goes wrong in this one — including writing the
  // accessory cache — the loop has to survive. A single exception escaping here used to leave the
  // plugin with no timer at all, silently dead until Homebridge was restarted.
  async _runSync() {
    this.syncTimer = null;
    if (this.stopped) {
      return;
    }

    const active = this.devices.filter((d) => !d.invalid);
    const succeeded = new Set();

    try {
      this._pruneOrphans();
      const desiredAll = new Set();

      for (const device of active) {
        if (this.stopped) {
          return;
        }
        try {
          const desired = await this._syncDevice(device);
          if (desired) {
            succeeded.add(device.serial);
            for (const uuid of desired) {
              desiredAll.add(uuid);
            }
            this._pruneSerial(device.serial, desired);
          }
        } catch (err) {
          this._reportFailure(device, err);
        }
      }

      this._pruneUnclaimed(active, succeeded, desiredAll);
      this._flushDirty();
    } catch (err) {
      this.log.error('[Sync] The pass could not be completed: %s', err && err.stack ? err.stack : err);
    } finally {
      this._scheduleNextSync(active.length - succeeded.size, succeeded.size);
    }
  }

  _scheduleNextSync(failures, successes) {
    if (this.stopped) {
      return;
    }

    let delayMs;
    // Checked before the retry backoff: once every device is out of calls each pass fails, and
    // backing off would wake the loop up every 15 minutes only to refuse its own requests.
    const blockedUntil = this.netro.blockedUntilAll();
    if (blockedUntil > 0) {
      this.retryAttempt = 0;
      delayMs = Math.max(60000, blockedUntil - Date.now() + 60000);
      this.log.warn('[Quota] Every Netro device is out of calls for today — next poll in %d min.',
        Math.round(delayMs / 60000));
    } else if (successes === 0 && failures > 0) {
      const index = Math.min(this.retryAttempt, RETRY_BACKOFF_MS.length - 1);
      delayMs = RETRY_BACKOFF_MS[index];
      this.retryAttempt += 1;
      this.log.warn('[Sync] No Netro device answered — retrying in %d s.', Math.round(delayMs / 1000));
    } else {
      this.retryAttempt = 0;
      let seconds = this.pollIntervalSeconds;
      if (this.netro.isLowOnTokens()) {
        seconds = Math.max(seconds, DEGRADED_POLL_SECONDS);
        this.log.warn('[Quota] Running low on Netro API calls (%s) — polling slowed down to %d s.',
          this.netro.quotaSummary(), seconds);
      }
      delayMs = seconds * 1000;
    }

    this.syncTimer = setTimeout(() => {
      this._runSync().catch((err) => this.log.error('[Sync] Unexpected failure: %s', err && err.stack ? err.stack : err));
    }, delayMs);
    this.syncTimer.unref();
  }

  async _syncDevice(device) {
    const state = this._stateFor(device.serial);
    const tryController = device.configuredType === 'controller'
      || (device.configuredType === 'auto' && state.kind !== 'sensor');
    const trySensor = device.configuredType === 'sensor'
      || (device.configuredType === 'auto' && state.kind !== 'controller');

    // Captured before the very first request of the pass: everything decided from this snapshot
    // is only valid if no command was issued while it travelled.
    const snapshotSeq = state.commandSeq;

    if (tryController) {
      let apiDevice = null;
      try {
        const body = await this.netro.info(device.serial);
        const payload = body && body.data ? body.data.device : null;
        // The zones array is what makes the payload a controller. Accepting any object here
        // would file a soil sensor as a controller, publish no valve, and offer a power
        // switch that posts set_status.json to a device that has no such setting.
        if (!payload || !Array.isArray(payload.zones)) {
          throw new NetroApiError('info.json answered without an irrigation controller payload');
        }
        apiDevice = payload;
      } catch (err) {
        if (!trySensor) {
          this._reportFailure(device, err);
          return null;
        }
        this.log.debug('[Discover] %s is not an irrigation controller (%s) — probing the soil sensor endpoint.',
          device.label, err.message);
      }
      // The apply step must not be caught by the discovery fallback above: a HomeKit failure
      // is not evidence that the device is a soil sensor.
      if (apiDevice) {
        state.kind = 'controller';
        state.lastError = null;
        return await this._applyController(device, state, apiDevice, snapshotSeq);
      }
    }

    if (trySensor) {
      let readings = null;
      try {
        const body = await this.netro.sensorData(device.serial);
        const list = body && body.data && Array.isArray(body.data.sensor_data) ? body.data.sensor_data : null;
        if (list) {
          // A controller serial answers this endpoint with error 4, so a well-formed answer is
          // enough to settle the family — waiting for a first reading made an empty window cost a
          // pointless info.json on every single poll.
          state.kind = 'sensor';
        }
        readings = list || [];
      } catch (err) {
        this._reportFailure(device, err);
        return null;
      }
      state.lastError = null;
      return this._applySensor(device, state, readings);
    }

    return null;
  }

  _reportFailure(device, err) {
    const state = this._stateFor(device.serial);
    const message = err && err.message ? err.message : String(err);
    if (state.lastError === message) {
      this.log.debug('[Netro] %s still unreachable: %s', device.label, message);
    } else {
      state.lastError = message;
      this.log.error('[Netro] %s unreachable: %s', device.label, message);
    }
    this._setFault(device.serial, 'the Netro API could not be reached');
  }

  _shutdown() {
    this.stopped = true;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    for (const timer of this.wateringTimers.values()) {
      clearTimeout(timer);
    }
    this.wateringTimers.clear();
    this.log.info('[Shutdown] Timers cleared.');
  }

  async _applyController(device, state, apiDevice, snapshotSeq) {
    // A request that resolves after shutdown must not register accessories into a platform
    // Homebridge has already torn down.
    if (this.stopped) {
      return null;
    }
    state.status = String(apiDevice.status || 'UNKNOWN').toUpperCase();

    const zones = apiDevice.zones;

    // info.json announces its zone count next to the array. When the two disagree the answer is
    // incomplete, and an incomplete answer is not evidence that a zone has disappeared: pruning on
    // it unregisters a paired valve for good, which is the one failure this plugin cannot undo.
    const declaredZones = util.toInt(apiDevice.zone_num);
    if (declaredZones !== null && declaredZones > 0 && zones.length !== declaredZones) {
      this.log.error('[Discover] %s served %d zone(s) but announces %d — the answer is incomplete. '
        + 'Nothing is published and nothing is removed on this pass.',
      device.label, zones.length, declaredZones);
      return this._keepExisting(device.serial);
    }

    const entries = [];
    // Any oddity in the field the identity is built from makes this answer unfit to remove an
    // accessory: a zone that looks new here is far more likely to be the paired one, described
    // badly, than a zone that has really gone.
    let identityIsSound = true;
    for (const zone of zones) {
      const rawIndex = zone.ith != null ? zone.ith : (zone.index != null ? zone.index : zone.id);
      const index = util.toInt(rawIndex);
      if (index === null) {
        identityIsSound = false;
        this.log.error('[Discover] %s: a zone has no usable "ith" index and is skipped: %j', device.label, zone);
        continue;
      }
      // 1.2.2 interpolated this field exactly as it arrived, so the seed keeps the raw form and
      // only the number sent to the API goes through toInt. "03" must stay "03": rewriting it as
      // "3" would build a different UUID and unpair the valve.
      const seedIndex = String(rawIndex);
      if (zone.ith == null || seedIndex !== String(index)) {
        identityIsSound = false;
      }
      if (device.includeZones && !device.includeZones.has(index)) {
        continue;
      }
      entries.push({ index, seedIndex, zone });
    }

    state.prunable = identityIsSound;
    if (!identityIsSound) {
      this.log.warn('[Discover] %s: at least one zone identity is not in its usual form — '
        + 'accessories are published but none is removed on this pass.', device.label);
    }

    if (entries.length === 0 && zones.length > 0 && device.includeZones) {
      this.log.error('[Config] %s: "Expose only these zones" (%s) matches none of the %d zones reported by the device. '
        + 'Nothing is published and nothing is removed — fix the zone list.',
      device.label, [...device.includeZones].join(', '), zones.length);
      return this._keepExisting(device.serial);
    }

    if (entries.length === 0) {
      this.log.warn('[Discover] %s reported no usable zone — no valve published.', device.label);
    } else {
      this.log.debug('[Discover] %s (%s, %d zone(s)) — exposing %s.', device.label, state.status,
        zones.length, entries.map((e) => `${e.index}:${e.zone.name}`).join(', '));
    }

    await this._refreshZoneMoisture(device, state);

    const desired = this.layout === 'grouped'
      ? this._buildGrouped(device, state, apiDevice, entries)
      : this._buildLegacy(device, state, apiDevice, entries);

    if (OFFLINE_STATUSES.has(state.status)) {
      this._setFault(device.serial, `the controller reports status ${state.status}`);
    } else {
      const established = await this._applyWateringState(device, state, snapshotSeq);
      this._setFault(device.serial, established
        ? null
        : 'its watering state could not be established from the API');
    }

    return desired;
  }

  _buildLegacy(device, state, apiDevice, entries) {
    const desired = new Set();
    const handles = new Map();

    for (const { index, seedIndex, zone } of entries) {
      const uuid = this.hap.uuid.generate(uuidSeeds.zone(device.serial, seedIndex));
      desired.add(uuid);

      const name = util.sanitizeName(zone.name, `Zone ${index}`);
      if (name !== String(zone.name || '')) {
        this.log.debug('[Naming] Zone name "%s" adjusted to "%s" for HomeKit.', zone.name, name);
      }

      const accessory = this._ensureAccessory(uuid, name, this.hap.Categories.SPRINKLER, 'legacy');
      this._setContext(accessory, 'deviceSerial', device.serial);
      this._setContext(accessory, 'zoneIndex', index);
      this._setContext(accessory, 'kind', 'zone');
      this._track(device.serial, accessory);
      this._rename(accessory, name);
      this._applyInformation(accessory, apiDevice, `${device.serial}-z${index}`, 'Netro irrigation controller');

      const valve = accessory.getService(this.Service.Valve) || accessory.addService(this.Service.Valve, name);
      this._configureValve(device, valve, index, zone, name);
      this._applyZoneMoisture(state, accessory, index, `moisture-${index}`, name);

      handles.set(index, { accessory, valve, name });
    }

    this.zoneHandles.set(device.serial, handles);
    desired.add(this._ensureControllerAccessory(device, state, apiDevice));
    return desired;
  }

  _buildGrouped(device, state, apiDevice, entries) {
    const uuid = this.hap.uuid.generate(uuidSeeds.irrigation(device.serial));
    const name = util.sanitizeName(device.customName || apiDevice.name || device.label, 'Netro');
    const accessory = this._ensureAccessory(uuid, name, this.hap.Categories.SPRINKLER, 'grouped');
    this._setContext(accessory, 'deviceSerial', device.serial);
    this._setContext(accessory, 'kind', 'irrigation');
    this._track(device.serial, accessory);
    this._rename(accessory, name);
    // Distinct from the serial the legacy controller accessory carries: switching layouts keeps
    // both alive, and two accessories sharing a serial number confuse the Home app.
    this._applyInformation(accessory, apiDevice, `${device.serial}-system`, 'Netro irrigation controller');

    const system = accessory.getService(this.Service.IrrigationSystem)
      || accessory.addService(this.Service.IrrigationSystem, name);
    this._setOptional(system, this.Characteristic.Name, name);
    system.updateCharacteristic(this.Characteristic.Active,
      ENABLED_STATUSES.has(state.status) ? this.Characteristic.Active.ACTIVE : this.Characteristic.Active.INACTIVE);
    system.updateCharacteristic(this.Characteristic.ProgramMode, this._programMode(entries));
    system.getCharacteristic(this.Characteristic.Active)
      .onSet(async (value) => this._serialize(device.serial,
        () => this._handleControllerPower(device, Number(value) === this.Characteristic.Active.ACTIVE)));

    const handles = new Map();
    const wanted = new Set();

    for (const { index, zone } of entries) {
      const subtype = `zone-${index}`;
      wanted.add(subtype);
      wanted.add(`moisture-${index}`);
      const zoneName = util.sanitizeName(zone.name, `Zone ${index}`);
      let valve = accessory.getServiceById(this.Service.Valve, subtype);
      if (!valve) {
        valve = accessory.addService(this.Service.Valve, zoneName, subtype);
        system.addLinkedService(valve);
      }
      this._configureValve(device, valve, index, zone, zoneName);
      this._setOptional(valve, this.Characteristic.ServiceLabelIndex, util.clamp(index, 1, 255));
      this._applyZoneMoisture(state, accessory, index, `moisture-${index}`, zoneName);
      handles.set(index, { accessory, valve, name: zoneName });
    }

    // Both the valve and the soil moisture sensor of a zone carry its index in their subtype, and
    // both have to go when the zone does: removing only the valve left a humidity tile with no
    // zone behind it, still showing its last reading.
    for (const service of [...accessory.services]) {
      const subtype = service.subtype;
      if (!subtype || wanted.has(subtype)) {
        continue;
      }
      const isZoneService = service.UUID === this.Service.Valve.UUID
        || (service.UUID === this.Service.HumiditySensor.UUID && subtype.startsWith('moisture-'));
      if (!isZoneService) {
        continue;
      }
      system.removeLinkedService(service);
      accessory.removeService(service);
      this.dirty.add(accessory);
      this.log.info('[Zones] Removed "%s" — the controller no longer reports that zone.', service.displayName);
    }

    this.zoneHandles.set(device.serial, handles);
    this._ensureSuspendSwitch(device, accessory, name);
    return new Set([uuid]);
  }

  _programMode(entries) {
    const scheduled = entries.some(({ zone }) => {
      const smart = String(zone.smart || '').toUpperCase();
      return smart === 'SMART' || smart === 'ASSISTANT';
    });
    return scheduled
      ? this.Characteristic.ProgramMode.PROGRAM_SCHEDULED
      : this.Characteristic.ProgramMode.NO_PROGRAM_SCHEDULED;
  }

  _configureValve(device, valve, index, zone, name) {
    this._setOptional(valve, this.Characteristic.Name, name);
    this._setOptional(valve, this.Characteristic.ConfiguredName, name);
    valve.updateCharacteristic(this.Characteristic.ValveType, this.Characteristic.ValveType.IRRIGATION);
    this._setOptional(valve, this.Characteristic.IsConfigured, zone.enabled === false
      ? this.Characteristic.IsConfigured.NOT_CONFIGURED
      : this.Characteristic.IsConfigured.CONFIGURED);
    this._setCustom(valve, this.Custom.NetroZoneMode, String(zone.smart || 'UNKNOWN').toUpperCase());

    // Homebridge restores the cached characteristic values, so a duration the user set from
    // the Home app survives a restart and is only replaced when there is nothing usable.
    const duration = valve.getCharacteristic(this.Characteristic.SetDuration);
    const currentDuration = Number(duration.value);
    if (!Number.isFinite(currentDuration) || currentDuration <= 0) {
      valve.updateCharacteristic(this.Characteristic.SetDuration, device.defaultDurationSec);
    }
    duration.onSet(() => {
      if (Number(valve.getCharacteristic(this.Characteristic.Active).value) === 1) {
        this.log.warn('[Watering] %s zone %d: the duration was changed while watering. '
          + 'Netro cannot extend a running cycle, so the new value applies to the next one.', device.label, index);
      }
    });

    valve.getCharacteristic(this.Characteristic.RemainingDuration)
      .onGet(() => this._remainingSeconds(device.serial, index));
    valve.getCharacteristic(this.Characteristic.Active)
      .onSet(async (value) => this._serialize(device.serial,
        () => this._handleActiveSet(device, index, valve, Number(value))));
  }

  _ensureControllerAccessory(device, state, apiDevice) {
    const uuid = this.hap.uuid.generate(uuidSeeds.controller(device.serial));
    const name = util.sanitizeName(device.customName || apiDevice.name || device.label, 'Netro');
    const accessory = this._ensureAccessory(uuid, name, this.hap.Categories.SWITCH, 'legacy');
    this._setContext(accessory, 'deviceSerial', device.serial);
    this._setContext(accessory, 'kind', 'controller');
    this._track(device.serial, accessory);
    this._rename(accessory, name);
    this._applyInformation(accessory, apiDevice, device.serial, 'Netro irrigation controller');

    const powerName = `${name} Enabled`;
    const power = accessory.getServiceById(this.Service.Switch, 'enabled')
      || accessory.addService(this.Service.Switch, powerName, 'enabled');
    this._setOptional(power, this.Characteristic.Name, powerName);
    this._setOptional(power, this.Characteristic.ConfiguredName, powerName);
    this._setCustom(power, this.Custom.NetroDeviceStatus, state.status);
    power.updateCharacteristic(this.Characteristic.On, ENABLED_STATUSES.has(state.status));
    power.getCharacteristic(this.Characteristic.On)
      .onSet(async (value) => this._serialize(device.serial,
        () => this._handleControllerPower(device, Boolean(value))));

    this._ensureSuspendSwitch(device, accessory, name);
    return uuid;
  }

  _ensureSuspendSwitch(device, accessory, name) {
    const suspendName = `${name} No Watering`;
    const suspend = accessory.getServiceById(this.Service.Switch, 'suspend')
      || accessory.addService(this.Service.Switch, suspendName, 'suspend');
    this._setOptional(suspend, this.Characteristic.Name, suspendName);
    this._setOptional(suspend, this.Characteristic.ConfiguredName, suspendName);
    // Homebridge restores the cached value, so a process that stopped in the second following a
    // suspension came back with the switch on — and an error left by a failed one stuck too. This
    // switch represents no readable state: it is always off at rest.
    suspend.updateCharacteristic(this.Characteristic.On, false);
    suspend.getCharacteristic(this.Characteristic.On)
      .onSet(async (value) => this._serialize(device.serial,
        () => this._handleSuspend(device, suspend, Boolean(value))));
  }

  _applyInformation(accessory, apiDevice, serialNumber, model) {
    const info = accessory.getService(this.Service.AccessoryInformation);
    if (!info) {
      return;
    }
    info.updateCharacteristic(this.Characteristic.Manufacturer, 'Netro');
    info.updateCharacteristic(this.Characteristic.Model, model);
    info.updateCharacteristic(this.Characteristic.SerialNumber, String(serialNumber));
    info.updateCharacteristic(this.Characteristic.FirmwareRevision, util.firmwareRevision(apiDevice.sw_version));
    if (apiDevice.version != null) {
      info.updateCharacteristic(this.Characteristic.HardwareRevision, String(apiDevice.version));
    }
  }

  _remainingSeconds(serial, index) {
    const endsAt = this.wateringEnds.get(`${serial}:${index}`);
    if (!endsAt) {
      return 0;
    }
    return util.clamp(Math.ceil((endsAt - Date.now()) / 1000), 0, MAX_DURATION_SECONDS);
  }

  // Returns false when the watering state could not be established, so the caller does not declare
  // the controller healthy on the strength of a reading it never got.
  async _applyWateringState(device, state, snapshotSeq) {
    if (Date.now() < state.graceUntil) {
      this.log.debug('[Watering] %s: within the post-command grace window, state left untouched.', device.label);
      return true;
    }

    // The whole snapshot, info.json included, has to predate no command: that first answer is what
    // decides the controller is not watering, and applying a stale one closes every valve.
    if (snapshotSeq !== undefined && state.commandSeq !== snapshotSeq) {
      this.log.debug('[Watering] %s: a command landed while this pass was reading — state left untouched.',
        device.label);
      return true;
    }

    const handles = this.zoneHandles.get(device.serial);
    if (!handles || handles.size === 0) {
      return true;
    }

    let running = new Map();
    if (state.status === 'WATERING') {
      const commandSeq = state.commandSeq;
      try {
        running = await this._runningZones(device);
      } catch (err) {
        this.log.warn('[Watering] %s: the running schedule could not be read (%s) — zone states left untouched.',
          device.label, err.message);
        return false;
      }
      // Compared against the value captured before the request went out: a command issued while
      // it was in flight makes the schedule that just came back predate the valve it describes.
      // Applying it would close a valve the user has just opened while the water is running.
      if (state.commandSeq !== commandSeq) {
        this.log.debug('[Watering] %s: a command landed while the schedule was being read — state left untouched.',
          device.label);
        return true;
      }
      // The controller says it is watering and no schedule says which zone. That is a
      // contradiction, not a proof that everything is closed: closing the valves here would hide
      // running water behind a shut tile.
      if (running.size === 0) {
        this.log.warn('[Watering] %s reports WATERING but no zone is listed as executing — '
          + 'the zone states are left as they are until the two agree.', device.label);
        return false;
      }
    }

    for (const [index, handle] of handles) {
      const endsAt = running.get(index);
      if (endsAt) {
        this.wateringEnds.set(`${device.serial}:${index}`, endsAt);
        handle.valve.updateCharacteristic(this.Characteristic.Active, 1);
        handle.valve.updateCharacteristic(this.Characteristic.InUse, 1);
        handle.valve.updateCharacteristic(this.Characteristic.RemainingDuration,
          this._remainingSeconds(device.serial, index));
        this._armEndTimer(device, index, handle.valve, endsAt);
      } else {
        this._clearZone(device.serial, index, handle.valve);
      }
    }

    this._refreshSystemInUse(device.serial);
    return true;
  }

  // IrrigationSystem.InUse is a required characteristic that nothing else writes, so the grouped
  // accessory would permanently report "not in use" while one of its valves is open.
  _refreshSystemInUse(serial) {
    if (this.layout !== 'grouped') {
      return;
    }
    const handles = this.zoneHandles.get(serial);
    if (!handles || handles.size === 0) {
      return;
    }
    const system = handles.values().next().value.accessory.getService(this.Service.IrrigationSystem);
    if (!system) {
      return;
    }
    const open = [...handles.values()]
      .filter((h) => Number(h.valve.getCharacteristic(this.Characteristic.InUse).value) === 1);
    system.updateCharacteristic(this.Characteristic.InUse,
      open.length > 0 ? this.Characteristic.InUse.IN_USE : this.Characteristic.InUse.NOT_IN_USE);
    // Nothing else writes it, so the parent tile showed no countdown at all while a zone ran.
    const remaining = open.reduce((longest, h) => {
      const value = Number(h.valve.getCharacteristic(this.Characteristic.RemainingDuration).value) || 0;
      return value > longest ? value : longest;
    }, 0);
    this._setOptional(system, this.Characteristic.RemainingDuration, remaining);
  }

  async _runningZones(device) {
    const body = await this.netro.schedules(device.serial);
    const list = body && body.data && Array.isArray(body.data.schedules) ? body.data.schedules : [];
    const running = new Map();
    for (const schedule of list) {
      if (!schedule || typeof schedule !== 'object') {
        continue;
      }
      if (String(schedule.status || '').toUpperCase() !== 'EXECUTING') {
        continue;
      }
      const index = util.toInt(schedule.zone);
      if (index === null) {
        continue;
      }
      // A schedule with no readable end_time used to be given one minute, which closed a running
      // half-hour cycle in HomeKit after sixty seconds. The end already known locally comes first,
      // and the last resort is the longest cycle HomeKit can express — erring on the open side.
      const parsed = util.parseNetroTime(schedule.end_time);
      const known = this.wateringEnds.get(`${device.serial}:${index}`);
      const endsAt = parsed || known || Date.now() + MAX_DURATION_SECONDS * 1000;
      if (!parsed) {
        this.log.warn('[Watering] %s zone %d is executing but its end time is unusable (%j) — '
          + 'the valve stays open until a readable one arrives.', device.label, index, schedule.end_time);
      }
      // Several executing schedules can name the same zone; the one that finishes last is the one
      // that says when the water really stops.
      const previous = running.get(index);
      running.set(index, previous && previous > endsAt ? previous : endsAt);
      this.log.info('[Watering] %s zone %d is running (source %s) until %s.',
        device.label, index, schedule.source || 'unknown', schedule.end_time || 'unknown');
    }
    return running;
  }

  _armEndTimer(device, index, valve, endsAt) {
    // A sync already in flight when Homebridge shuts down finishes its pass, and would
    // otherwise arm a timer after _shutdown() has emptied the map.
    if (this.stopped) {
      return;
    }
    const key = `${device.serial}:${index}`;
    const existing = this.wateringTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    // The 60-minute HomeKit ceiling belongs to the characteristic, not to the deadline: a two-hour
    // cycle started in the Netro app was being closed in HomeKit after 61 minutes. The delay is
    // capped only to stay well inside the 32-bit setTimeout range, and re-armed if the real end is
    // further out than that.
    const remainingMs = endsAt - Date.now() + 5000;
    const capped = remainingMs > MAX_TIMER_MS;
    const delayMs = util.clamp(remainingMs, 1000, MAX_TIMER_MS);
    const timer = setTimeout(() => {
      this.wateringTimers.delete(key);
      if (this.stopped) {
        return;
      }
      // The cycle is longer than one timer can span; nothing has ended yet.
      if (capped) {
        this._armEndTimer(device, index, valve, endsAt);
        return;
      }
      // No stop_water here: the controller stops on its own after the duration it was given,
      // and stop_water would cut every zone of the device.
      this._clearZone(device.serial, index, valve);
      this._refreshSystemInUse(device.serial);
      this.log.info('[Watering] %s zone %d finished.', device.label, index);
    }, delayMs);
    timer.unref();
    this.wateringTimers.set(key, timer);
  }

  _clearZone(serial, index, valve) {
    const key = `${serial}:${index}`;
    this.wateringEnds.delete(key);
    const timer = this.wateringTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.wateringTimers.delete(key);
    }
    valve.updateCharacteristic(this.Characteristic.Active, 0);
    valve.updateCharacteristic(this.Characteristic.InUse, 0);
    valve.updateCharacteristic(this.Characteristic.RemainingDuration, 0);
  }

  async _handleActiveSet(device, index, valve, value) {
    if (value === 1) {
      await this._startZone(device, index, valve);
      return;
    }
    // stop_water.json carries no zone and cuts the whole controller. A scene that switches
    // several zone tiles off, or a second tap on a tile already off, would stop the zones that
    // really are watering. InUse still lets the stop through whenever water may be flowing.
    const alreadyClosed = Number(valve.getCharacteristic(this.Characteristic.Active).value) !== 1
      && Number(valve.getCharacteristic(this.Characteristic.InUse).value) !== 1;
    if (alreadyClosed) {
      this.log.debug('[Watering] %s zone %d was already closed — no device-wide stop sent.',
        device.label, index);
      return;
    }
    await this._stopDevice(device, `zone ${index} was switched off`);
  }

  async _startZone(device, index, valve) {
    const raw = Number(valve.getCharacteristic(this.Characteristic.SetDuration).value);
    const durationSec = util.clamp(raw > 0 ? raw : device.defaultDurationSec,
      MIN_DURATION_SECONDS, MAX_DURATION_SECONDS);
    const durationMin = Math.max(1, Math.round(durationSec / 60));

    // Only the call itself is guarded. Everything below runs after the controller has accepted the
    // cycle, and a local failure there must not be reported as a refusal: HomeKit would show a
    // closed valve while the water is running.
    let body;
    try {
      body = await this.netro.water(device.serial, [index], durationMin);
    } catch (err) {
      this.log.error('[Watering] %s zone %d could not be started: %s', device.label, index, err.message);
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    this._markCommand(device.serial);
    const endsAt = this._scheduledEnd(body, index) || Date.now() + durationMin * 60000;
    this.wateringEnds.set(`${device.serial}:${index}`, endsAt);
    valve.updateCharacteristic(this.Characteristic.InUse, 1);
    valve.updateCharacteristic(this.Characteristic.RemainingDuration,
      this._remainingSeconds(device.serial, index));
    this._armEndTimer(device, index, valve, endsAt);
    this._refreshSystemInUse(device.serial);
    this.log.info('[Watering] %s zone %d started for %d min.', device.label, index, durationMin);
  }

  _scheduledEnd(body, index) {
    const list = body && body.data && Array.isArray(body.data.schedules) ? body.data.schedules : [];
    for (const schedule of list) {
      // A null or non-object entry used to throw here, and the throw was read as a refused start.
      if (!schedule || typeof schedule !== 'object' || util.toInt(schedule.zone) !== index) {
        continue;
      }
      const endsAt = util.parseNetroTime(schedule.end_time);
      if (endsAt) {
        return endsAt;
      }
    }
    return null;
  }

  async _stopDevice(device, reason) {
    const handles = this.zoneHandles.get(device.serial) || new Map();
    this.log.info('[Watering] %s: stop_water is device-wide, stopping %d zone(s) — %s.',
      device.label, handles.size, reason);

    // The retry loop covers the call and nothing else. Closing the tiles inside it meant that a
    // HomeKit update throwing after an accepted stop sent a second device-wide stop, which would
    // cut a cycle started in between.
    let lastError = null;
    let accepted = false;
    for (let attempt = 1; attempt <= STOP_ATTEMPTS; attempt += 1) {
      try {
        await this.netro.stopWater(device.serial);
        accepted = true;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < STOP_ATTEMPTS) {
          await sleep(500 * attempt);
        }
      }
    }

    if (!accepted) {
      this.log.error('[Watering] %s: stop_water FAILED after %d attempts (%s). Water may still be running, '
        + 'so the valve is deliberately left ON in HomeKit.', device.label, STOP_ATTEMPTS,
      lastError && lastError.message ? lastError.message : lastError);
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    this._markCommand(device.serial);
    for (const [index, handle] of handles) {
      this._clearZone(device.serial, index, handle.valve);
    }
    this._refreshSystemInUse(device.serial);
    this.log.info('[Watering] %s: watering stopped.', device.label);
    return true;
  }

  async _handleControllerPower(device, enabled) {
    try {
      await this.netro.setStatus(device.serial, enabled);
      this._markCommand(device.serial);
      this.log.info('[Netro] %s %s.', device.label, enabled ? 'enabled' : 'set to standby');
    } catch (err) {
      this.log.error('[Netro] %s could not be %s: %s', device.label, enabled ? 'enabled' : 'disabled', err.message);
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  async _handleSuspend(device, service, on) {
    if (!on) {
      return;
    }
    const reset = () => {
      const timer = setTimeout(() => service.updateCharacteristic(this.Characteristic.On, false), 1000);
      timer.unref();
    };
    try {
      await this.netro.noWater(device.serial, this.suspendDays);
      this.log.info('[Netro] %s: watering suspended for %d day(s). The Netro API offers no way to cancel it, '
        + 'so this switch turns itself back off.', device.label, this.suspendDays);
      reset();
    } catch (err) {
      this.log.error('[Netro] %s: watering could not be suspended: %s', device.label, err.message);
      reset();
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  async _refreshZoneMoisture(device, state) {
    if (state.moistureAt && Date.now() - state.moistureAt < MOISTURE_REFRESH_MS) {
      return;
    }
    // Stamped before the call, not after a success: a controller whose model never answers this
    // endpoint would otherwise be asked again on every single poll and burn the daily quota.
    state.moistureAt = Date.now();
    try {
      const body = await this.netro.moistures(device.serial);
      const list = body && body.data && Array.isArray(body.data.moistures) ? body.data.moistures : [];
      const latest = new Map();
      for (const entry of list) {
        const index = util.toInt(entry.zone);
        const value = util.toFiniteNumber(entry.moisture);
        if (index === null || value === null) {
          continue;
        }
        const date = String(entry.date || '');
        const previous = latest.get(index);
        if (!previous || date > previous.date) {
          latest.set(index, { date, moisture: util.clamp(Math.round(value), 0, 100) });
        }
      }
      state.moisture = latest;
    } catch (err) {
      // The stamp is set before the call so a model that never answers this endpoint is not asked
      // again on every poll. A transient failure is a different thing: rewinding the stamp leaves a
      // much shorter backoff, instead of publishing the last value as current for six hours.
      state.moistureAt = Date.now() - MOISTURE_REFRESH_MS + MOISTURE_RETRY_MS;
      this.log.debug('[Moisture] %s: estimated soil moisture unavailable (%s) — retrying in %d min.',
        device.label, err.message, Math.round(MOISTURE_RETRY_MS / 60000));
    }
  }

  _applyZoneMoisture(state, accessory, index, subtype, zoneName) {
    const reading = state.moisture.get(index);
    if (!reading) {
      return;
    }
    const name = `${zoneName} Soil Moisture`;
    let service = accessory.getServiceById(this.Service.HumiditySensor, subtype);
    if (!service) {
      service = accessory.addService(this.Service.HumiditySensor, name, subtype);
      this.dirty.add(accessory);
      this.log.info('[Moisture] Added estimated soil moisture for "%s".', zoneName);
    }
    this._setOptional(service, this.Characteristic.Name, name);
    this._setOptional(service, this.Characteristic.ConfiguredName, name);
    service.updateCharacteristic(this.Characteristic.CurrentRelativeHumidity, reading.moisture);
  }

  _applySensor(device, state, readings) {
    if (this.stopped) {
      return null;
    }
    const uuid = this.hap.uuid.generate(uuidSeeds.sensor(device.serial));
    // The most recent upload can carry nothing but its timestamp. Taking it and only then finding
    // it empty used to throw away the perfectly good reading that arrived an hour earlier.
    const usable = (entry) => entry && (util.toFiniteNumber(entry.moisture) !== null
      || util.toFiniteNumber(entry.celsius) !== null
      || util.toFiniteNumber(entry.sunlight) !== null
      || util.toFiniteNumber(entry.battery_level) !== null);
    const latest = readings.reduce((best, entry) => {
      const at = util.parseNetroTime(entry && entry.time);
      if (at === null || !usable(entry)) {
        return best;
      }
      return !best || at > best.at ? { at, entry } : best;
    }, null);

    const moisture = latest && util.toFiniteNumber(latest.entry.moisture);
    const celsius = latest && util.toFiniteNumber(latest.entry.celsius);
    const sunlightKilolux = latest && util.toFiniteNumber(latest.entry.sunlight);
    const battery = latest && util.toFiniteNumber(latest.entry.battery_level);

    if (!latest || (moisture === null && celsius === null && sunlightKilolux === null && battery === null)) {
      this.log.warn('[Whisperer] %s answered but reported no usable measurement yet — no HomeKit service created.',
        device.label);
      // Releases before 2.0.0 stored no serial on the sensor accessory, so it is not tracked and
      // _keepExisting cannot see it. Claiming the seed directly is what keeps a Whisperer paired
      // since 1.x from being unregistered on the first empty measurement window.
      // The endpoint answered, so the sensor is reachable whatever it had to report. Leaving the
      // connectivity fault up would keep every tile unresponsive until the next hourly upload.
      this._setFault(device.serial, null);
      const keep = this._keepExisting(device.serial);
      keep.add(uuid);
      return keep;
    }

    // Latched only once a reading proves the family: an irrigation controller whose info.json
    // simply timed out would otherwise be filed as a soil sensor and never probed again.
    state.kind = 'sensor';

    if (!state.sensorLogged) {
      state.sensorLogged = true;
      this.log.info('[Whisperer] %s first reading at %s: %j', device.label, latest.entry.time, latest.entry);
    }

    const name = util.sanitizeName(device.label, `Netro Whisperer ${device.serial}`);
    const accessory = this._ensureAccessory(uuid, name, this.hap.Categories.SENSOR, 'legacy');
    this._setContext(accessory, 'deviceSerial', device.serial);
    this._setContext(accessory, 'kind', 'sensor');
    this._track(device.serial, accessory);
    this._rename(accessory, name);
    this._applyInformation(accessory, { sw_version: null, version: null }, device.serial, 'Netro Whisperer');

    const fresh = Date.now() - latest.at <= SENSOR_STALE_MS;
    if (!fresh) {
      this.log.warn('[Whisperer] %s last reported at %s — measurements are marked inactive.',
        device.label, latest.entry.time);
    }

    if (moisture !== null) {
      const service = accessory.getService(this.Service.HumiditySensor)
        || accessory.addService(this.Service.HumiditySensor, `${name} Soil Moisture`);
      service.updateCharacteristic(this.Characteristic.CurrentRelativeHumidity, util.clamp(moisture, 0, 100));
      this._setOptional(service, this.Characteristic.StatusActive, fresh);
    }

    if (celsius !== null) {
      const service = accessory.getService(this.Service.TemperatureSensor)
        || accessory.addService(this.Service.TemperatureSensor, `${name} Soil Temperature`);
      service.updateCharacteristic(this.Characteristic.CurrentTemperature, util.clamp(celsius, -270, 100));
      this._setOptional(service, this.Characteristic.StatusActive, fresh);
    }

    if (sunlightKilolux !== null) {
      const service = accessory.getService(this.Service.LightSensor)
        || accessory.addService(this.Service.LightSensor, `${name} Sunlight`);
      // The API reports kilolux; HomeKit caps CurrentAmbientLightLevel at 100 000 lux and
      // full sunlight (120 klux) goes past it.
      service.updateCharacteristic(this.Characteristic.CurrentAmbientLightLevel,
        util.clamp(sunlightKilolux * 1000, MIN_LUX, MAX_LUX));
      this._setOptional(service, this.Characteristic.StatusActive, fresh);
    }

    // sensor_data.json reports the battery as an integer percentage, unlike info.json which
    // documents a float in [0,1] for the Pixie controller.
    if (battery !== null) {
      const level = util.clamp(Math.round(battery), 0, 100);
      const service = accessory.getService(this.Service.Battery)
        || accessory.addService(this.Service.Battery, `${name} Battery`);
      service.updateCharacteristic(this.Characteristic.BatteryLevel, level);
      service.updateCharacteristic(this.Characteristic.StatusLowBattery, level <= 20
        ? this.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
        : this.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);
      service.updateCharacteristic(this.Characteristic.ChargingState,
        this.Characteristic.ChargingState.NOT_CHARGEABLE);
    }

    this._setFault(device.serial, null);
    return new Set([uuid]);
  }

  // Re-applied on every pass, not only when the reason changes: each pass rewrites the real
  // characteristic values first, which clears the error HomeKit uses to show "no response".
  _setFault(serial, reason) {
    const state = this._stateFor(serial);
    const changed = state.faultReason !== reason;
    state.faultReason = reason;

    const accessories = this.deviceAccessories.get(serial);
    if (accessories) {
      const faultValue = reason
        ? this.Characteristic.StatusFault.GENERAL_FAULT
        : this.Characteristic.StatusFault.NO_FAULT;
      const errorValue = reason ? new Error(`Netro device ${serial}: ${reason}`) : null;

      for (const accessory of accessories) {
        this._faultAccessory(accessory, errorValue, faultValue);
      }
    }

    if (!changed) {
      return;
    }
    if (reason) {
      this.log.warn('[Netro] %s marked as not responding in HomeKit — %s.', util.maskSerial(serial), reason);
    } else {
      this.log.info('[Netro] %s is responding again.', util.maskSerial(serial));
    }
  }

  // Writing an Error into a characteristic is how hap-nodejs reports "no response" to the Home
  // app; StatusFault is what third-party controllers read instead.
  _faultAccessory(accessory, errorValue, faultValue = null) {
    const fault = faultValue !== null
      ? faultValue
      : this.Characteristic.StatusFault.GENERAL_FAULT;
    for (const service of accessory.services) {
      if (service.UUID === this.Service.AccessoryInformation.UUID) {
        continue;
      }
      this._setOptional(service, this.Characteristic.StatusFault, fault);
      if (errorValue) {
        for (const characteristic of this._reportableCharacteristics(service)) {
          service.updateCharacteristic(characteristic, errorValue);
        }
      }
    }
  }

  _reportableCharacteristics(service) {
    switch (service.UUID) {
      case this.Service.Valve.UUID:
        return [this.Characteristic.Active, this.Characteristic.InUse];
      case this.Service.IrrigationSystem.UUID:
        return [this.Characteristic.Active, this.Characteristic.InUse];
      case this.Service.Switch.UUID:
        return [this.Characteristic.On];
      case this.Service.HumiditySensor.UUID:
        return [this.Characteristic.CurrentRelativeHumidity];
      case this.Service.TemperatureSensor.UUID:
        return [this.Characteristic.CurrentTemperature];
      case this.Service.LightSensor.UUID:
        return [this.Characteristic.CurrentAmbientLightLevel];
      default:
        return [];
    }
  }

  // Deleting these automatically was a trap: a serial mistyped in the settings looks exactly like
  // a device the user removed, and two polls later the paired valve is gone for good along with
  // its room, its scenes and its automations. A typo must not cost a pairing, so an accessory
  // whose device is simply absent from the configuration is reported and left alone. Zones a
  // reachable controller no longer reports are still removed — that check has evidence behind it.
  _pruneOrphans() {
    const configured = new Set(this.devices.map((d) => d.serial));
    for (const accessory of this.accessories) {
      const serial = accessory.context ? accessory.context.deviceSerial : null;
      if (!serial || configured.has(serial) || this.orphansLogged.has(accessory.UUID)) {
        continue;
      }
      this.orphansLogged.add(accessory.UUID);
      this.log.warn('[Cache] "%s" belongs to Netro device %s, which is not in the configuration. '
        + 'It is kept as it is: if that device really is gone, remove the accessory from the '
        + 'Homebridge settings page. Check the serial first — a typo looks exactly the same here.',
      accessory.displayName, util.maskSerial(serial));
    }
  }

  _pruneSerial(serial, desired) {
    if (!this.autoPrune || !this._stateFor(serial).prunable) {
      return;
    }
    const tracked = this.deviceAccessories.get(serial);
    if (!tracked) {
      return;
    }
    for (const accessory of [...tracked]) {
      if (desired.has(accessory.UUID)) {
        this.missCount.delete(accessory.UUID);
        continue;
      }
      // Accessories built by the other layout are kept so that switching `layout` back
      // does not destroy the pairing of the accessories it restores.
      const accessoryLayout = (accessory.context && accessory.context.layout) || 'legacy';
      if (accessoryLayout !== this.layout) {
        // Kept so that switching the layout back restores its pairing, but nothing drives it in the
        // active layout. Marking it unresponsive is honest; leaving it looking operable is not.
        this._faultAccessory(accessory,
          new Error(`Netro device ${serial}: this accessory belongs to the "${accessoryLayout}" layout, which is not active`));
        continue;
      }
      this._countMiss(accessory, `no longer reported by device ${serial}`);
    }
  }

  _pruneUnclaimed(active, succeeded, desiredAll) {
    if (!this.autoPrune || active.length === 0 || succeeded.size !== active.length) {
      return;
    }
    for (const accessory of [...this.accessories]) {
      if (accessory.context && accessory.context.deviceSerial) {
        continue;
      }
      if (desiredAll.has(accessory.UUID)) {
        continue;
      }
      this._countMiss(accessory, 'left over from an earlier version of the plugin');
    }
  }

  _countMiss(accessory, reason) {
    const misses = (this.missCount.get(accessory.UUID) || 0) + 1;
    this.missCount.set(accessory.UUID, misses);
    if (misses < PRUNE_CONFIRMATIONS) {
      this.log.info('[Prune] "%s" is %s (%d/%d confirmations) — kept for now.',
        accessory.displayName, reason, misses, PRUNE_CONFIRMATIONS);
      return;
    }
    this._unregister(accessory, reason);
  }
}

module.exports = { NetroPlatform };
