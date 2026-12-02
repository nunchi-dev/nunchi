import { asString, readProp, stringArray } from '../../core/read.js';
import type { SignalError } from '../../core/types.js';
import { isGecko, type ParamCollector, settleAll } from '../_shared/util.js';

/** One `requestMediaKeySystemAccess` probe. */
export interface KeySystemQuery {
  readonly label: string;
  readonly keySystem: string;
  readonly robustness: string;
  readonly encryptionScheme?: string;
  readonly sessionType?: 'temporary' | 'persistent-license';
}

const VIDEO_TYPE = 'video/mp4; codecs="avc1.42E01E"';
const AUDIO_TYPE = 'audio/mp4; codecs="mp4a.40.2"';

const WIDEVINE = 'com.widevine.alpha';
const WIDEVINE_ROBUSTNESS = [
  'SW_SECURE_CRYPTO',
  'SW_SECURE_DECODE',
  'HW_SECURE_CRYPTO',
  'HW_SECURE_DECODE',
  'HW_SECURE_ALL',
];
/**
 * `com.microsoft.playready.recommendation` and `.recommendation.3000` are left out: on Windows,
 * Chromium logs a console warning for every access to them (plan §7.5 forbids console output).
 * The legacy and hardware names below stay silent.
 */
const PLAYREADY_SYSTEMS = ['com.microsoft.playready', 'com.microsoft.playready.hardware'];
const FAIRPLAY_SYSTEMS = [
  'com.apple.fps',
  'com.apple.fps.1_0',
  'com.apple.fps.2_0',
  'com.apple.fps.3_0',
];

/** ClearKey only: safe in every engine. */
export const CLEARKEY_QUERIES: readonly KeySystemQuery[] = [
  { label: 'clearkey', keySystem: 'org.w3.clearkey', robustness: '' },
];

/**
 * Commercial key systems (registry `params.keySystems`): Widevine robustness levels (L1/L3),
 * encryption schemes and persistent licences, PlayReady security levels and FairPlay.
 */
export const DRM_QUERIES: readonly KeySystemQuery[] = [
  ...WIDEVINE_ROBUSTNESS.map((robustness) => ({
    label: `widevine:${robustness}`,
    keySystem: WIDEVINE,
    robustness,
  })),
  ...['cenc', 'cbcs', 'cbcs-1-9'].map((encryptionScheme) => ({
    label: `widevine:SW_SECURE_CRYPTO:${encryptionScheme}`,
    keySystem: WIDEVINE,
    robustness: 'SW_SECURE_CRYPTO',
    encryptionScheme,
  })),
  {
    label: 'widevine:SW_SECURE_CRYPTO:persistent-license',
    keySystem: WIDEVINE,
    robustness: 'SW_SECURE_CRYPTO',
    sessionType: 'persistent-license',
  },
  ...PLAYREADY_SYSTEMS.flatMap((keySystem) =>
    ['', '150', '2000', '3000'].map((robustness) => ({
      label: `${keySystem}:${robustness || 'default'}`,
      keySystem,
      robustness,
    })),
  ),
  ...FAIRPLAY_SYSTEMS.map((keySystem) => ({ label: keySystem, keySystem, robustness: '' })),
];

/** What `MediaKeySystemAccess.getConfiguration()` granted. */
export interface GrantedConfiguration {
  readonly initDataTypes: string[] | null;
  readonly distinctiveIdentifier: string | null;
  readonly persistentState: string | null;
  readonly sessionTypes: string[] | null;
  readonly videoCapabilities: ReadonlyArray<Record<string, string | null>> | null;
  readonly audioCapabilities: ReadonlyArray<Record<string, string | null>> | null;
}

export interface KeySystemResult {
  readonly label: string;
  readonly keySystem: string;
  readonly supported: boolean;
  /** `NotSupportedError` is the expected answer for an unsupported system; other names are signals. */
  readonly error: SignalError | null;
  readonly configuration: GrantedConfiguration | null;
}

/** Raw value of media.eme (catalog M3). */
export interface EmeRaw {
  readonly results: readonly KeySystemResult[];
  /**
   * Commercial key systems were not probed: in Gecko a request for a disabled or not yet installed
   * CDM shows a DRM notification bar, a visible side effect that T1 must not cause.
   */
  readonly commercialSkipped: boolean;
}

function requestConfig(query: KeySystemQuery): MediaKeySystemConfiguration {
  const capability = (contentType: string): MediaKeySystemMediaCapability => ({
    contentType,
    robustness: query.robustness,
    ...(query.encryptionScheme ? { encryptionScheme: query.encryptionScheme } : {}),
  });
  const persistent = query.sessionType === 'persistent-license';
  return {
    initDataTypes: query.keySystem.startsWith('com.apple.fps') ? ['sinf', 'skd'] : ['cenc'],
    videoCapabilities: [capability(VIDEO_TYPE)],
    audioCapabilities: [capability(AUDIO_TYPE)],
    // Never ask for a distinctive identifier: on Android it can raise a protected-content prompt.
    distinctiveIdentifier: 'not-allowed',
    persistentState: persistent ? 'required' : 'optional',
    sessionTypes: [query.sessionType ?? 'temporary'],
  };
}

const capabilities = (value: unknown): Array<Record<string, string | null>> | null => {
  if (!Array.isArray(value)) return null;
  return value.map((item) => ({
    contentType: asString(readProp(item, 'contentType')),
    robustness: asString(readProp(item, 'robustness')),
    encryptionScheme: asString(readProp(item, 'encryptionScheme')),
  }));
};

function granted(access: unknown): GrantedConfiguration | null {
  const getConfiguration = readProp(access, 'getConfiguration');
  if (typeof getConfiguration !== 'function') return null;
  let config: unknown;
  try {
    config = (getConfiguration as () => unknown).call(access);
  } catch {
    return null;
  }
  return {
    initDataTypes: stringArray(readProp(config, 'initDataTypes')),
    distinctiveIdentifier: asString(readProp(config, 'distinctiveIdentifier')),
    persistentState: asString(readProp(config, 'persistentState')),
    sessionTypes: stringArray(readProp(config, 'sessionTypes')),
    videoCapabilities: capabilities(readProp(config, 'videoCapabilities')),
    audioCapabilities: capabilities(readProp(config, 'audioCapabilities')),
  };
}

/**
 * Probes key systems with `requestMediaKeySystemAccess` only. It never creates MediaKeys, which
 * could start CDM provisioning (network traffic on Android) or a licence exchange.
 */
/** Registry `params` of media.eme: every query and the fixed parts of each configuration. */
export const EME_PARAMS = Object.freeze({
  videoType: VIDEO_TYPE,
  audioType: AUDIO_TYPE,
  distinctiveIdentifier: 'not-allowed',
  clearKey: CLEARKEY_QUERIES,
  commercial: DRM_QUERIES,
  geckoCommercialSkipped: true,
});

export const emeCollector: ParamCollector<EmeRaw> = {
  id: 'media.eme',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  requires: { secureContext: true },
  timeoutMs: 3000,
  params: EME_PARAMS,
  supports: (env) =>
    typeof readProp(readProp(env.global, 'navigator'), 'requestMediaKeySystemAccess') ===
    'function',
  async collect({ env }) {
    const navigator = readProp(env.global, 'navigator');
    const request = readProp(navigator, 'requestMediaKeySystemAccess') as (
      keySystem: string,
      configs: MediaKeySystemConfiguration[],
    ) => Promise<unknown>;
    const commercialSkipped = isGecko(env.global);
    const queries = commercialSkipped ? CLEARKEY_QUERIES : [...CLEARKEY_QUERIES, ...DRM_QUERIES];
    const outcomes = await settleAll(queries, async (query) =>
      granted(await request.call(navigator, query.keySystem, [requestConfig(query)])),
    );
    return {
      results: outcomes.map(({ item, value, error }) => ({
        label: item.label,
        keySystem: item.keySystem,
        supported: error === null,
        error,
        configuration: value,
      })),
      commercialSkipped,
    };
  },
};
