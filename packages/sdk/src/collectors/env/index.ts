import type { Collector } from '../../core/types.js';
import { apiSurfaceCollector } from './api-surface.js';
import { authPaymentCollector } from './auth-payment.js';
import { deviceApisCollector } from './device-apis.js';
import { hardwareCollector } from './hardware.js';
import { intlCollector } from './intl.js';
import { navigatorCollector } from './navigator.js';
import { networkInfoCollector } from './network-info.js';
import { permissionsCollector } from './permissions.js';
import { privacyTracesCollector } from './privacy-traces.js';
import { screenCollector } from './screen.js';
import { storageCollector } from './storage.js';
import { uachCollector } from './uach.js';

export { type ApiSurfaceRaw, apiSurfaceCollector } from './api-surface.js';
export { type AuthPaymentRaw, authPaymentCollector } from './auth-payment.js';
export { type DeviceApisRaw, deviceApisCollector } from './device-apis.js';
export { type HardwareRaw, hardwareCollector } from './hardware.js';
export { type IntlRaw, intlCollector } from './intl.js';
export { type NavigatorRaw, navigatorCollector } from './navigator.js';
export { type NetworkInfoRaw, networkInfoCollector } from './network-info.js';
export { type PermissionsRaw, permissionsCollector } from './permissions.js';
export { type PrivacyTracesRaw, privacyTracesCollector } from './privacy-traces.js';
export { type ScreenRaw, screenCollector } from './screen.js';
export { type StorageRaw, storageCollector } from './storage.js';
export { type UachRaw, uachCollector } from './uach.js';

/** Browser and environment properties (catalog B1–B12, registry category `env`). */
export const envCollectors: readonly Collector[] = [
  navigatorCollector,
  uachCollector,
  hardwareCollector,
  screenCollector,
  intlCollector,
  permissionsCollector,
  storageCollector,
  networkInfoCollector,
  apiSurfaceCollector,
  privacyTracesCollector,
  deviceApisCollector,
  authPaymentCollector,
];
