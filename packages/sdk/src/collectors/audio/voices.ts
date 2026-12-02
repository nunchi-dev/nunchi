import { asBoolean, asString, readProp } from '../../core/read.js';
import { EVENT_LOOP_TIMEOUT_MS, type ParamCollector, within } from '../_shared/util.js';

/** One `SpeechSynthesisVoice`, exactly as exposed. */
export interface VoiceRaw {
  readonly name: string | null;
  readonly lang: string | null;
  readonly localService: boolean | null;
  readonly default: boolean | null;
  readonly voiceURI: string | null;
}

/**
 * Raw value of audio.speech-voices (catalog A6). The signal is `repro: emulator`: a pinned
 * environment must regenerate this record bit for bit, so it holds the voice list only. How long
 * the collector waited, and whether `voiceschanged` won the race against the wait, depend on the
 * visit; the result envelope's `ms` already carries the duration.
 */
export interface SpeechVoicesRaw {
  /** Voices in the order `getVoices()` returned them (the order is part of the signal). */
  readonly voices: readonly VoiceRaw[];
}

/**
 * How long to wait for engines that load voices asynchronously (Chromium) when the first
 * `getVoices()` is empty: until `voiceschanged` or this many milliseconds, as ThumbmarkJS
 * `getSpeech` does (W9 adapter input).
 */
export const VOICES_WAIT_MS = 800;

interface SynthesisLike {
  getVoices(): ArrayLike<unknown>;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

function readVoices(synth: SynthesisLike): VoiceRaw[] {
  const list = synth.getVoices();
  const voices: VoiceRaw[] = [];
  for (let i = 0; i < list.length; i++) {
    const voice = list[i];
    voices.push({
      name: asString(readProp(voice, 'name')),
      lang: asString(readProp(voice, 'lang')),
      localService: asBoolean(readProp(voice, 'localService')),
      default: asBoolean(readProp(voice, 'default')),
      voiceURI: asString(readProp(voice, 'voiceURI')),
    });
  }
  return voices;
}

const synthesisOf = (global: object): SynthesisLike | null => {
  const synth = readProp(global, 'speechSynthesis');
  return typeof readProp(synth, 'getVoices') === 'function' ? (synth as SynthesisLike) : null;
};

/** Reads the speech synthesis voice list; never speaks. */
export const speechVoicesCollector: ParamCollector<SpeechVoicesRaw> = {
  id: 'audio.speech-voices',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: EVENT_LOOP_TIMEOUT_MS,
  params: { voicesChangedWaitMs: VOICES_WAIT_MS },
  supports: (env) => synthesisOf(env.global) !== null,
  async collect({ env, signal }) {
    const synth = synthesisOf(env.global);
    if (!synth) throw new Error('speechSynthesis is not available');
    const first = readVoices(synth);
    if (first.length > 0 || typeof synth.addEventListener !== 'function') {
      return { voices: first };
    }
    let listener: () => void = () => undefined;
    const changed = new Promise<void>((resolve) => {
      listener = resolve;
      synth.addEventListener?.('voiceschanged', listener);
    });
    try {
      await within(changed, VOICES_WAIT_MS, undefined, signal);
    } finally {
      synth.removeEventListener?.('voiceschanged', listener);
    }
    return { voices: readVoices(synth) };
  },
};
