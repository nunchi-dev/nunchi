import { readProp } from '../../core/read.js';
import { type JsValue, jsNumber } from '../_shared/jsvalue.js';
import type { ParamCollector } from '../_shared/util.js';
import { audioContextOf, closeContext } from './context.js';

/** Raw value of audio.live.props (catalog A4), read from a live context that is closed at once. */
export interface LivePropsRaw {
  /** Output device's preferred rate in Hz. */
  readonly sampleRate: JsValue;
  /** Seconds (jsvalue). */
  readonly baseLatency: JsValue;
  readonly outputLatency: JsValue;
  readonly maxChannelCount: JsValue;
  /** State right after construction: `suspended` or `running` (autoplay policy). */
  readonly initialState: string | null;
  /** `'sinkId' in context`: the output-device selection API exists. */
  readonly sinkIdSupported: boolean;
}

/** `name in target`, false when the check throws. */
function hasMember(target: object, name: string): boolean {
  try {
    return name in target;
  } catch {
    return false;
  }
}

/**
 * Reads live AudioContext properties without ever starting a source, then closes the context
 * before returning (plan §2.5, §7.5). The AliExpress script left its contexts open; this collector
 * is covered by the Bluetooth multipoint regression test.
 */
export const livePropsCollector: ParamCollector<LivePropsRaw> = {
  id: 'audio.live.props',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  supports: (env) => audioContextOf(env.global) !== null,
  async collect({ env }) {
    const Live = audioContextOf(env.global);
    if (!Live) throw new Error('AudioContext is not available');
    const audio = new Live();
    try {
      // Read the state first: it is the autoplay-policy signal and must not be disturbed.
      const initialState = readProp(audio, 'state');
      return {
        sampleRate: jsNumber(readProp(audio, 'sampleRate')),
        baseLatency: jsNumber(readProp(audio, 'baseLatency')),
        outputLatency: jsNumber(readProp(audio, 'outputLatency')),
        maxChannelCount: jsNumber(readProp(readProp(audio, 'destination'), 'maxChannelCount')),
        initialState: typeof initialState === 'string' ? initialState : null,
        sinkIdSupported: hasMember(audio, 'sinkId'),
      };
    } finally {
      await closeContext(audio);
    }
  },
};
