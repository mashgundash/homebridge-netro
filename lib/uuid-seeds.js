'use strict';

// The HomeKit identity of an accessory is the SHA-1 of these strings. Changing one of them
// unpairs the matching accessory: the Home app loses its room, its name, and every scene and
// automation that referenced it. `zone` and `sensor` have been published since 1.x and are
// frozen; `controller` and `irrigation` were introduced in 2.0.0 and are frozen from now on.
const uuidSeeds = {
  zone: (serial, zoneIndex) => `netro-${serial}-zone-${zoneIndex}`,
  sensor: (serial) => `netro-${serial}-sensor`,
  controller: (serial) => `netro-${serial}-controller`,
  irrigation: (serial) => `netro-${serial}-irrigation`,
};

module.exports = { uuidSeeds };
