import { readProp } from '../../core/read.js';
import { type JsValue, jsNumber } from '../_shared/jsvalue.js';
import type { ParamCollector } from '../_shared/util.js';
import { audioContextOf, closeContext } from './context.js';

/**
 * Raw value of audio.live.props (catalog A4), read from a live context that is closed at once.
 * The collector runs only after a user gesture and reads `initialState` synchronously right after
 * construction. Chromium starts rendering during construction and reports `running`; Gecko (and
 * WebKit, per the spec) report `suspended` at that moment and switch with a later statechange. So
 * the value tells engines apart and says nothing about an autoplay setting.
 */
export interface LivePropsRaw {
  /** Output device's preferred rate in Hz. */
  readonly sampleRate: JsValue;
  /** Seconds (jsvalue). */
  readonly baseLatency: JsValue;
  readonly outputLatency: JsValue;
  readonly maxChannelCount: JsValue;
  /** State read right after construction: `running` only where rendering starts at construction. */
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
 *
 * T2 and gated on user activation (plan §1.3, §7.3: live audio properties come after a gesture).
 * Constructing an AudioContext before one makes Firefox log "An AudioContext was prevented from
 * starting automatically", and a context that is allowed to start opens the output device, so
 * no live context is ever created on a page the visitor has not interacted with.
 */
export const livePropsCollector: ParamCollector<LivePropsRaw> = {
  id: 'audio.live.props',
  version: 1,
  tier: 'T2',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  requires: { userActivation: true },
  timeoutMs: 1000,
  supports: (env) => audioContextOf(env.global) !== null,
  async collect({ env }) {
    const Live = audioContextOf(env.global);
    if (!Live) throw new Error('AudioContext is not available');
    const audio = new Live();
    try {
      // Read the state first, synchronously after construction: it tells engines apart (plan §4.5 A4).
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
