'use strict';

const { NetroPlatform } = require('./platform');

module.exports = (api) => {
  api.registerPlatform('homebridge-netro', 'Netro', NetroPlatform);
};
