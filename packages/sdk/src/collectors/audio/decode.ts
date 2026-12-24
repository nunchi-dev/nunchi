import type { SignalError } from '../../core/types.js';
import { EVENT_LOOP_TIMEOUT_MS, errorOf, type ParamCollector } from '../_shared/util.js';
import {
  type ChannelEvidence,
  channelEvidence,
  decodeAudio,
  offlineAudioContextOf,
} from './context.js';
import { DECODE_CLIPS, type ReferenceClip } from './decodeClips.js';

/** One reference clip as the platform decoder returned it. */
export interface DecodedClip {
  readonly name: string;
  readonly error: SignalError | null;
  readonly sampleRate: number | null;
  readonly length: number | null;
  /** PCM of each decoded channel travels as a pcm-f32le blob. */
  readonly channels: readonly ChannelEvidence[];
}

/** Raw value of audio.decode (catalog A3). */
export interface AudioDecodeRaw {
  readonly clips: readonly DecodedClip[];
}

function clipBytes(clip: ReferenceClip): ArrayBuffer {
  const binary = atob(clip.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/**
 * Decodes small synthetic clips (MP3, AAC, Opus, Vorbis, FLAC and a WAV control) with
 * `decodeAudioData`. Hypothesis under test (plan §4.5, registry status `research`): platform
 * decoders (AudioToolbox, Media Foundation, FFmpeg builds) return different PCM. Each clip is
 * decoded at its native rate so that resampling does not mask decoder differences. T4: it runs
 * only in research mode, so the six decodes never add to a default run.
 */
export const audioDecodeCollector: ParamCollector<AudioDecodeRaw> = {
  id: 'audio.decode',
  version: 1,
  tier: 'T4',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  timeoutMs: EVENT_LOOP_TIMEOUT_MS,
  params: {
    clips: DECODE_CLIPS.map(({ name, mediaType, sampleRate, sha256 }) => ({
      name,
      mediaType,
      sampleRate,
      sha256,
    })),
  },
  supports: (env) => offlineAudioContextOf(env.global) !== null,
  async collect(ctx) {
    const Offline = offlineAudioContextOf(ctx.env.global);
    if (!Offline) throw new Error('OfflineAudioContext is not available');
    const clips: DecodedClip[] = [];
    for (const clip of DECODE_CLIPS) {
      if (ctx.signal.aborted) break;
      try {
        const buffer = await decodeAudio(new Offline(1, 1, clip.sampleRate), clipBytes(clip));
        clips.push({
          name: clip.name,
          error: null,
          sampleRate: buffer.sampleRate,
          length: buffer.length,
          channels: await channelEvidence(ctx, buffer),
        });
      } catch (error) {
        clips.push({
          name: clip.name,
          error: errorOf(error),
          sampleRate: null,
          length: null,
          channels: [],
        });
      }
    }
    return { clips };
  },
};
