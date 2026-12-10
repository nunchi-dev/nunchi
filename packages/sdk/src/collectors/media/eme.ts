import { CollectorTimeoutError } from '../../core/errors.js';
import { asString, readProp, stringArray } from '../../core/read.js';
import type { SignalError } from '../../core/types.js';
import { isGecko, type ParamCollector, settleAll, within } from '../_shared/util.js';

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

/** ClearKey, the only key system probed on Gecko (see `commercialSkipped`). */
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
   * Commercial key systems were not probed: in desktop Gecko a request for a disabled or not yet
   * installed CDM shows a DRM notification bar and can start the CDM download.
   */
  readonly commercialSkipped: boolean;
}

/**
 * Audio robustness of every query, whatever level the query probes. CDMs cap audio and video
 * robustness separately (desktop Chromium's Widevine: audio up to SW_SECURE_CRYPTO, video up to
 * SW_SECURE_DECODE), and a configuration whose audio capability is unsupported fails as a whole,
 * so the probed level and scheme go on the video capability only.
 */
const AUDIO_ROBUSTNESS: Readonly<Record<string, string>> = { [WIDEVINE]: 'SW_SECURE_CRYPTO' };

function requestConfig(query: KeySystemQuery): MediaKeySystemConfiguration {
  const persistent = query.sessionType === 'persistent-license';
  return {
    initDataTypes: query.keySystem.startsWith('com.apple.fps') ? ['sinf', 'skd'] : ['cenc'],
    videoCapabilities: [
      {
        contentType: VIDEO_TYPE,
        robustness: query.robustness,
        ...(query.encryptionScheme ? { encryptionScheme: query.encryptionScheme } : {}),
      },
    ],
    audioCapabilities: [
      { contentType: AUDIO_TYPE, robustness: AUDIO_ROBUSTNESS[query.keySystem] ?? '' },
    ],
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
 * How long one request may wait for the visitor's answer to the browser's DRM prompt (Firefox for
 * Android's "allow DRM-controlled content", Brave's Widevine opt-in). When other requests were
 * answered, an unanswered one is recorded as that key system's `TimeoutError`; when none was, the
 * run itself times out (see `collect`).
 */
export const PROMPT_WAIT_MS = 25_000;

/**
 * The run's timeout: the prompt wait plus room for the answered requests, as W1's other T3
 * collectors that can prompt (geolocation, device list, screen details) allow 30 s. 3 s ended the
 * run before a visitor could answer, so the platform the prompt appears on never yielded data
 * (review sdk-media-r2-1).
 */
const EME_TIMEOUT_MS = 30_000;

/** `within` fallback of a request the visitor has not answered. */
const UNANSWERED = Symbol('unanswered');

/** Registry `params` of media.eme: every query and the fixed parts of each configuration. */
export const EME_PARAMS = Object.freeze({
  promptWaitMs: PROMPT_WAIT_MS,
  videoType: VIDEO_TYPE,
  audioType: AUDIO_TYPE,
  audioRobustness: { ...AUDIO_ROBUSTNESS, default: '' },
  distinctiveIdentifier: 'not-allowed',
  clearKey: CLEARKEY_QUERIES,
  commercial: DRM_QUERIES,
  geckoCommercialSkipped: true,
});

/**
 * Probes key systems with `requestMediaKeySystemAccess` only. It never creates MediaKeys, which
 * could start CDM provisioning (network traffic on Android) or a licence exchange.
 *
 * T3, gated on the `encrypted-media` consent: `requestMediaKeySystemAccess` itself can raise
 * browser UI. Brave asks to install and enable Widevine on every `com.widevine.alpha` request
 * while Widevine is off (its default), and Firefox for Android asks the visitor to allow
 * DRM-controlled content for any supported key system, ClearKey included. No engine check makes
 * that safe at T1 (plan §7.5: no API that can prompt below T3).
 */
export const emeCollector: ParamCollector<EmeRaw> = {
  id: 'media.eme',
  version: 1,
  tier: 'T3',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  requires: { secureContext: true, permission: ['encrypted-media'] },
  timeoutMs: EME_TIMEOUT_MS,
  params: EME_PARAMS,
  supports: (env) =>
    typeof readProp(readProp(env.global, 'navigator'), 'requestMediaKeySystemAccess') ===
    'function',
  async collect({ env, signal }) {
    const navigator = readProp(env.global, 'navigator');
    const request = readProp(navigator, 'requestMediaKeySystemAccess') as (
      keySystem: string,
      configs: MediaKeySystemConfiguration[],
    ) => Promise<unknown>;
    const commercialSkipped = isGecko(env.global);
    const queries = commercialSkipped ? CLEARKEY_QUERIES : [...CLEARKEY_QUERIES, ...DRM_QUERIES];
    let unanswered = 0;
    const outcomes = await settleAll(queries, async (query) => {
      const access = await within(
        request.call(navigator, query.keySystem, [requestConfig(query)]),
        PROMPT_WAIT_MS,
        UNANSWERED,
        signal,
      );
      if (access === UNANSWERED) {
        unanswered++;
        throw signal.aborted
          ? Object.assign(new Error('the run was aborted'), { name: 'AbortError' })
          : Object.assign(new Error(`not answered within ${PROMPT_WAIT_MS} ms`), {
              name: 'TimeoutError',
            });
      }
      return granted(access);
    });
    // No request was answered: the visitor left the prompt open, and nothing was observed about
    // the browser (always so in Gecko, which asks for ClearKey only). A record of that would
    // count as collected and keep the plan from asking again for the signal's whole TTL, so the
    // run ends as a timeout, as an unanswered prompt does in W1's prompting collectors (review
    // sdk-media-r3-1).
    if (unanswered === queries.length) {
      if (signal.aborted) {
        throw Object.assign(new Error('the run was aborted'), { name: 'AbortError' });
      }
      throw new CollectorTimeoutError(emeCollector.id, PROMPT_WAIT_MS);
    }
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
