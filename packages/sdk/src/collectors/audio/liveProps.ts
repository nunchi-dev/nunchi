import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';
import { finiteOrNull } from '../_shared/util.js';
import { audioContextOf, closeContext } from './context.js';

/** Raw value of audio.live.props (catalog A4), read from a live context that is closed at once. */
export interface LivePropsRaw {
  /** Output device's preferred rate in Hz. */
  readonly sampleRate: number | null;
  readonly baseLatency: number | null;
  readonly outputLatency: number | null;
  readonly maxChannelCount: number | null;
  /** State right after construction: `suspended` or `running` (autoplay policy). */
  readonly initialState: string | null;
  readonly sinkIdSupported: boolean;
}

/**
 * Reads live AudioContext properties without ever starting a source, then closes the context
 * before returning (plan §2.5, §7.5). The AliExpress script left its contexts open; this collector
 * is covered by the Bluetooth multipoint regression test.
 */
export const livePropsCollector: Collector<LivePropsRaw> = {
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
        sampleRate: finiteOrNull(readProp(audio, 'sampleRate')),
        baseLatency: finiteOrNull(readProp(audio, 'baseLatency')),
        outputLatency: finiteOrNull(readProp(audio, 'outputLatency')),
        maxChannelCount: finiteOrNull(readProp(readProp(audio, 'destination'), 'maxChannelCount')),
        initialState: typeof initialState === 'string' ? initialState : null,
        sinkIdSupported: typeof readProp(Live.prototype, 'setSinkId') === 'function',
      };
    } finally {
      await closeContext(audio);
    }
  },
};
