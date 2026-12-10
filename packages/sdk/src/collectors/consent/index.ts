import type { Collector } from '../../core/types.js';
import { deviceListCollector } from './device-list.js';
import { geolocationCollector } from './geolocation.js';
import { screenDetailsCollector } from './screen-details.js';

export { type DeviceListRaw, deviceListCollector } from './device-list.js';
export { type GeolocationRaw, geolocationCollector } from './geolocation.js';
export { type ScreenDetailsRaw, screenDetailsCollector } from './screen-details.js';

/**
 * T3 collectors that run only after explicit per-feature consent (catalog H4–H6). They may show a
 * browser permission prompt, so the runner skips them unless the consent UI granted the
 * permission they declare in `requires.permission`; call `collectAfterConsent` from the consent
 * UI's click handler.
 */
export const consentCollectors: readonly Collector[] = [
  screenDetailsCollector,
  deviceListCollector,
  geolocationCollector,
];
