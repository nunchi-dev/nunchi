import { EVENT_LOOP_TIMEOUT_MS, type ParamCollector } from '../_shared/util.js';
import {
  type CapabilityQuery,
  type CapabilityResult,
  canPlayTypes,
  mediaCapabilities,
  sourceSupport,
} from '../media/mediaCapabilities.js';

/** Audio MIME types probed with `canPlayType` and `isTypeSupported` (registry `params.types`). */
export const AUDIO_TYPES: readonly string[] = [
  'audio/mpeg',
  'audio/mp4; codecs="mp4a.40.2"',
  'audio/mp4; codecs="mp4a.40.5"',
  'audio/mp4; codecs="mp4a.40.29"',
  'audio/mp4; codecs="mp4a.69"',
  'audio/mp4; codecs="mp4a.6B"',
  'audio/aac',
  'audio/x-m4a',
  'audio/webm; codecs="opus"',
  'audio/ogg; codecs="opus"',
  'audio/mp4; codecs="opus"',
  'audio/webm; codecs="vorbis"',
  'audio/ogg; codecs="vorbis"',
  'audio/flac',
  'audio/ogg; codecs="flac"',
  'audio/mp4; codecs="flac"',
  'audio/wav; codecs="1"',
  'audio/mp4; codecs="alac"',
  'audio/mp4; codecs="ac-3"',
  'audio/mp4; codecs="ec-3"',
  'audio/mp4; codecs="ac-4"',
  'audio/mp4; codecs="dtsc"',
  'audio/mp4; codecs="dtse"',
  'audio/mp4; codecs="dtsx"',
  'audio/mp4; codecs="mhm1.0x0D"',
  'audio/3gpp',
  'audio/amr',
];

const audioQuery = (
  label: string,
  contentType: string,
  channels: string,
  bitrate: number,
  samplerate: number,
  spatialRendering?: boolean,
): CapabilityQuery => ({
  label,
  config: {
    type: 'media-source',
    audio: {
      contentType,
      channels,
      bitrate,
      samplerate,
      ...(spatialRendering === undefined ? {} : { spatialRendering }),
    },
  },
});

/** Media Capabilities `decodingInfo` queries, including spatial rendering (Dolby Atmos class). */
export const AUDIO_DECODING_QUERIES: readonly CapabilityQuery[] = [
  audioQuery('aac-lc-2ch', 'audio/mp4; codecs="mp4a.40.2"', '2', 128000, 48000),
  audioQuery('he-aac-2ch', 'audio/mp4; codecs="mp4a.40.5"', '2', 64000, 48000),
  audioQuery('opus-2ch', 'audio/webm; codecs="opus"', '2', 128000, 48000),
  audioQuery('flac-2ch', 'audio/mp4; codecs="flac"', '2', 1000000, 48000),
  audioQuery('ac3-6ch', 'audio/mp4; codecs="ac-3"', '6', 640000, 48000),
  audioQuery('eac3-6ch', 'audio/mp4; codecs="ec-3"', '6', 640000, 48000),
  audioQuery('eac3-6ch-spatial', 'audio/mp4; codecs="ec-3"', '6', 640000, 48000, true),
  audioQuery('ac4-6ch-spatial', 'audio/mp4; codecs="ac-4"', '6', 640000, 48000, true),
  audioQuery('dtsx-8ch-spatial', 'audio/mp4; codecs="dtsx"', '8', 1500000, 48000, true),
  audioQuery('mpegh-spatial', 'audio/mp4; codecs="mhm1.0x0D"', '6', 640000, 48000, true),
];

/** Raw value of audio.codecs (catalog A7). `null` marks an API this context lacks. */
export interface AudioCodecsRaw {
  readonly canPlayType: Record<string, string | null> | null;
  readonly mediaSource: Record<string, boolean | null> | null;
  readonly managedMediaSource: Record<string, boolean | null> | null;
  readonly decodingInfo: readonly CapabilityResult[] | null;
}

export const audioCodecsCollector: ParamCollector<AudioCodecsRaw> = {
  id: 'audio.codecs',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: EVENT_LOOP_TIMEOUT_MS,
  params: { types: AUDIO_TYPES, decoding: AUDIO_DECODING_QUERIES },
  async collect({ env }) {
    return {
      canPlayType: canPlayTypes(env.global, 'audio', AUDIO_TYPES),
      mediaSource: sourceSupport(env.global, 'MediaSource', AUDIO_TYPES),
      managedMediaSource: sourceSupport(env.global, 'ManagedMediaSource', AUDIO_TYPES),
      decodingInfo: await mediaCapabilities(env.global, 'decodingInfo', AUDIO_DECODING_QUERIES),
    };
  },
};
