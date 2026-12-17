import { errorOf, settle, waitBudget } from '../../core/probe.js';
import { asBoolean, asNumber, asString, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';
import { crossOriginAncestor } from './frames.js';

/**
 * Raw privacy-setting traces (registry: env.privacy-traces, catalog B10). Only direct traces are
 * read here; a private-mode verdict is derived on the server from env.storage and others, so
 * `privateMode` is always `null` from the SDK (ADR 0002). Fields from W9 contract §2 and W5.
 */
export interface PrivacyTracesRaw {
  /** `navigator.brave` exists. */
  readonly brave: boolean;
  /** `navigator.brave.isBrave()`. */
  readonly isBrave: boolean | null;
  readonly globalPrivacyControl: boolean | null;
  readonly doNotTrack: string | null;
  /** `window.doNotTrack` (legacy location, Safari and old Edge). */
  readonly windowDoNotTrack: string | null;
  readonly cookieEnabled: boolean | null;
  /**
   * FingerprintJS `areCookiesEnabled`: writes `cookietest=1; SameSite=Strict;`, reads it back and
   * deletes it; `false` on error.
   */
  readonly cookieWriteTest: boolean;
  /** `attributionSourceId ?? attributionsourceid` of a new `<a>` (Safari ad attribution). */
  readonly attributionSourceId: string | number | null;
  /** `window.top !== window`. */
  readonly framed: boolean;
  /** An ancestor frame has another origin. */
  readonly crossOriginAncestor: boolean;
  /** Always `null` from the SDK: the private-mode verdict is derived on the server. */
  readonly privateMode: null;
  /** `document.hasStorageAccess()`: false in partitioned or blocked third-party contexts. */
  readonly hasStorageAccess: boolean | null;
  /**
   * Rejection of `hasStorageAccess()` as thrown, or `TimeoutError` when it did not settle within
   * 500 ms, or within the shorter wait the collector's time limit left (`message` gives the wait).
   */
  readonly storageAccessError: SignalError | null;
}

function cookieWriteTest(document: Document | undefined): boolean {
  if (!document) return false;
  try {
    document.cookie = 'cookietest=1; SameSite=Strict;';
    const found = document.cookie.indexOf('cookietest=') !== -1;
    document.cookie = 'cookietest=1; SameSite=Strict; expires=Thu, 01-Jan-1970 00:00:01 GMT';
    return found;
  } catch {
    return false;
  }
}

function attributionSourceId(document: Document | undefined): string | number | null {
  if (!document) return null;
  try {
    const link = document.createElement('a') as HTMLAnchorElement & Record<string, unknown>;
    const camel = link.attributionSourceId;
    const value = camel !== undefined && camel !== null ? camel : link.attributionsourceid;
    return asString(value) ?? asNumber(value);
  } catch {
    return null;
  }
}

/** Upper bound for `isBrave()` and `hasStorageAccess()`, which can stay pending. */
const CALL_TIMEOUT_MS = 500;

export const privacyTracesCollector: Collector<PrivacyTracesRaw> = {
  id: 'env.privacy-traces',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  async collect({ env, deadline }) {
    const scope = env.global;
    const navigator = readProp(scope, 'navigator');
    const brave = readProp(navigator, 'brave');
    const isBraveFn = readProp(brave, 'isBrave');
    const document = readProp(scope, 'document') as Document | undefined;
    const hasAccessFn = readProp(document, 'hasStorageAccess');
    // Both calls are awaited at once, each for at most CALL_TIMEOUT_MS and never past the run's
    // deadline. One after the other, two calls that never settle took 500 + 500 ms, the whole
    // limit of 1 s, and the runner then dropped the record with everything read so far (#59).
    const wait = waitBudget(deadline, env.now, CALL_TIMEOUT_MS);
    const [isBrave, access] = await Promise.all([
      typeof isBraveFn === 'function'
        ? settle((isBraveFn as () => Promise<boolean>).call(brave), wait, 'isBrave')
        : null,
      typeof hasAccessFn === 'function'
        ? settle((hasAccessFn as () => Promise<boolean>).call(document), wait, 'hasStorageAccess')
        : null,
    ]);
    return {
      brave: brave !== undefined,
      isBrave: isBrave?.ok ? asBoolean(isBrave.value) : null,
      globalPrivacyControl: asBoolean(readProp(navigator, 'globalPrivacyControl')),
      doNotTrack: asString(readProp(navigator, 'doNotTrack')),
      windowDoNotTrack: asString(readProp(scope, 'doNotTrack')),
      cookieEnabled: asBoolean(readProp(navigator, 'cookieEnabled')),
      cookieWriteTest: cookieWriteTest(document),
      attributionSourceId: attributionSourceId(document),
      framed: readProp(scope, 'top') !== scope,
      crossOriginAncestor: crossOriginAncestor(scope),
      privateMode: null,
      hasStorageAccess: access?.ok ? asBoolean(access.value) : null,
      storageAccessError: access ? errorOf(access) : null,
    };
  },
};
