import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';
import { encodeJs, type JsValue } from '../_shared/jsvalue.js';

/**
 * Raw microphone track (registry: audio.mic-track, catalog A8). T3: `getUserMedia` prompts for the
 * microphone, so the runner starts it only after the visitor granted `microphone` in the consent
 * UI. The track is stopped as soon as it is read; no audio is recorded.
 */
export interface MicTrackRaw {
  /** The track's label: the device name, such as "MacBook Pro Microphone". */
  readonly label: string | null;
  /**
   * `getSettings()`, keys sorted (sampleRate, sampleSize, channelCount, echoCancellation,
   * autoGainControl, noiseSuppression, latency…), without `deviceId` and `groupId`: those are
   * random identifiers the browser keeps per origin, which hw.device-list already reads.
   */
  readonly settings: { readonly [key: string]: JsValue } | null;
  /** `getCapabilities()`, keys sorted; null where the browser has no such method. */
  readonly capabilities: { readonly [key: string]: JsValue } | null;
  /** Keys of `navigator.mediaDevices.getSupportedConstraints()` that are true, sorted. */
  readonly supportedConstraints: string[] | null;
}

const CONSTRAINTS = { audio: true, video: false };

/** Random per-origin identifiers, left out of the record (see `MicTrackRaw.settings`). */
const IDENTIFIERS = new Set(['deviceId', 'groupId']);

/** Own keys of a plain record but the identifiers, sorted, each value in the jsvalue form. */
function sortedRecord(value: unknown): { [key: string]: JsValue } | null {
  if (value === null || typeof value !== 'object') return null;
  const out: { [key: string]: JsValue } = {};
  for (const key of Object.keys(value).sort()) {
    if (IDENTIFIERS.has(key)) continue;
    out[key] = encodeJs((value as Record<string, unknown>)[key]);
  }
  return out;
}

function call(target: unknown, method: string): unknown {
  const fn = readProp(target, method);
  return typeof fn === 'function' ? (fn as () => unknown).call(target) : null;
}

export const micTrackCollector: Collector<MicTrackRaw> = {
  id: 'audio.mic-track',
  version: 1,
  tier: 'T3',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  requires: { secureContext: true, permission: ['microphone'] },
  timeoutMs: 30_000,
  params: CONSTRAINTS,
  supports: (env) =>
    typeof readProp(readProp(readProp(env.global, 'navigator'), 'mediaDevices'), 'getUserMedia') ===
    'function',
  async collect({ env }) {
    const mediaDevices = readProp(readProp(env.global, 'navigator'), 'mediaDevices');
    const supported = call(mediaDevices, 'getSupportedConstraints');
    const supportedConstraints =
      supported !== null && typeof supported === 'object'
        ? Object.keys(supported)
            .filter((key) => (supported as Record<string, unknown>)[key] === true)
            .sort()
        : null;
    // Once the prompt is answered the stream opens even if the run gave up waiting, so every path
    // below stops its tracks: the microphone indicator must not stay on.
    const stream = await (mediaDevices as MediaDevices).getUserMedia(CONSTRAINTS);
    const tracks = (call(stream, 'getTracks') as MediaStreamTrack[] | null) ?? [];
    try {
      const track = (call(stream, 'getAudioTracks') as MediaStreamTrack[] | null)?.[0] ?? tracks[0];
      const label = readProp(track, 'label');
      return {
        label: typeof label === 'string' ? label : null,
        settings: sortedRecord(call(track, 'getSettings')),
        capabilities: sortedRecord(call(track, 'getCapabilities')),
        supportedConstraints,
      };
    } finally {
      for (const track of tracks) call(track, 'stop');
    }
  },
};
