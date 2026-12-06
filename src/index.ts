import type { API } from 'homebridge';

import { IntermissionPlatform } from './platform.js';
import { PLATFORM_NAME } from './settings.js';

/** Plugin entry point: registers the dynamic platform with Homebridge. */
export default (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, IntermissionPlatform);
};
