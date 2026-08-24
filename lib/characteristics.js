'use strict';

// Plugin-owned UUIDs, deliberately outside the Elgato E863F1xx range: Eve renders any
// characteristic it finds there with its own semantics, so reusing that range for values
// Eve does not define would make it display nonsense. Third-party controllers (Eve,
// Controller for HomeKit, Home+) show these as read-only text; the Home app ignores them.
const ZONE_MODE_UUID = 'b0347c90-9db8-4094-8c74-b6b7709601a0';
const DEVICE_STATUS_UUID = '2683bfaf-2dda-4d54-8924-589709ab9d48';

let built = null;

function buildCharacteristics(hap) {
  if (built) {
    return built;
  }

  const { Characteristic, Formats, Perms } = hap;

  class NetroZoneMode extends Characteristic {
    constructor() {
      super('Netro Zone Mode', ZONE_MODE_UUID, {
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        maxLen: 32,
      });
      this.value = '';
    }
  }
  NetroZoneMode.UUID = ZONE_MODE_UUID;

  class NetroDeviceStatus extends Characteristic {
    constructor() {
      super('Netro Device Status', DEVICE_STATUS_UUID, {
        format: Formats.STRING,
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        maxLen: 32,
      });
      this.value = '';
    }
  }
  NetroDeviceStatus.UUID = DEVICE_STATUS_UUID;

  built = { NetroZoneMode, NetroDeviceStatus };
  return built;
}

module.exports = { buildCharacteristics };
