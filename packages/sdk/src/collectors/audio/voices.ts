import { asBoolean, asString, readProp } from '../../core/read.js';
import { type ParamCollector, within } from '../_shared/util.js';

/** One `SpeechSynthesisVoice`, exactly as exposed. */
export interface VoiceRaw {
  readonly name: string | null;
  readonly lang: string | null;
  readonly localService: boolean | null;
  readonly default: boolean | null;
  readonly voiceURI: string | null;
}

/** Raw value of audio.speech-voices (catalog A6). */
export interface SpeechVoicesRaw {
  /** Voices in the order `getVoices()` returned them (the order is part of the signal). */
  readonly voices: readonly VoiceRaw[];
  /** `voiceschanged` fired before the wait ended. */
  readonly voicesChangedFired: boolean;
  /**
   * Milliseconds spent before the list was read: 0 when the first `getVoices()` returned voices,
   * otherwise until `voiceschanged` or the 800 ms wait (ThumbmarkJS getSpeech, W9 adapter input).
   */
  readonly waitedMs: number;
}

/** How long to wait for engines that load voices asynchronously (Chromium). */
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
  timeoutMs: 1500,
  params: { voicesChangedWaitMs: VOICES_WAIT_MS },
  supports: (env) => synthesisOf(env.global) !== null,
  async collect({ env, signal }) {
    const synth = synthesisOf(env.global);
    if (!synth) throw new Error('speechSynthesis is not available');
    const started = env.now();
    const first = readVoices(synth);
    if (first.length > 0 || typeof synth.addEventListener !== 'function') {
      return { voices: first, voicesChangedFired: false, waitedMs: 0 };
    }
    let fired = false;
    let listener: () => void = () => undefined;
    const changed = new Promise<void>((resolve) => {
      listener = () => {
        fired = true;
        resolve();
      };
      synth.addEventListener?.('voiceschanged', listener);
    });
    try {
      await within(changed, VOICES_WAIT_MS, undefined, signal);
    } finally {
      synth.removeEventListener?.('voiceschanged', listener);
    }
    return {
      voices: readVoices(synth),
      voicesChangedFired: fired,
      waitedMs: Math.round(env.now() - started),
    };
  },
};
