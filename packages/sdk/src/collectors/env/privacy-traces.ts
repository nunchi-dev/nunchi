import { errorOf, settle } from '../../core/probe.js';
import { asBoolean, asString, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

/**
 * Raw privacy-setting traces (registry: env.privacy-traces, catalog B10). Only direct traces are
 * read here; private-mode estimates are derived on the server from env.storage and others. The
 * third-party cookie test needs a second site and is not run without one.
 */
export interface PrivacyTracesRaw {
  /** `navigator.brave` exists. */
  readonly braveObject: boolean;
  /** `navigator.brave.isBrave()`. */
  readonly isBrave: boolean | null;
  readonly globalPrivacyControl: boolean | null;
  readonly doNotTrack: string | null;
  /** `window.doNotTrack` (legacy location, Safari and old Edge). */
  readonly windowDoNotTrack: string | null;
  readonly cookieEnabled: boolean | null;
  /** `document.hasStorageAccess()`: false in partitioned or blocked third-party contexts. */
  readonly hasStorageAccess: boolean | null;
  readonly storageAccessError: SignalError | null;
}

export const privacyTracesCollector: Collector<PrivacyTracesRaw> = {
  id: 'env.privacy-traces',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  async collect({ env }) {
    const scope = env.global;
    const navigator = readProp(scope, 'navigator');
    const brave = readProp(navigator, 'brave');
    const isBraveFn = readProp(brave, 'isBrave');
    const isBrave =
      typeof isBraveFn === 'function'
        ? await settle((isBraveFn as () => Promise<boolean>).call(brave), 500, 'isBrave')
        : null;
    const document = readProp(scope, 'document');
    const hasAccessFn = readProp(document, 'hasStorageAccess');
    const access =
      typeof hasAccessFn === 'function'
        ? await settle(
            (hasAccessFn as () => Promise<boolean>).call(document),
            500,
            'hasStorageAccess',
          )
        : null;
    return {
      braveObject: brave !== undefined,
      isBrave: isBrave?.ok ? asBoolean(isBrave.value) : null,
      globalPrivacyControl: asBoolean(readProp(navigator, 'globalPrivacyControl')),
      doNotTrack: asString(readProp(navigator, 'doNotTrack')),
      windowDoNotTrack: asString(readProp(scope, 'doNotTrack')),
      cookieEnabled: asBoolean(readProp(navigator, 'cookieEnabled')),
      hasStorageAccess: access?.ok ? asBoolean(access.value) : null,
      storageAccessError: access ? errorOf(access) : null,
    };
  },
};
