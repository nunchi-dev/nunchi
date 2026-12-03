import { asBoolean, readProp } from '../../core/read.js';
import type { SignalError } from '../../core/types.js';
import {
  EVENT_LOOP_TIMEOUT_MS,
  globalFunction,
  type ParamCollector,
  settleAll,
} from '../_shared/util.js';

type Kind = 'VideoDecoder' | 'VideoEncoder' | 'AudioDecoder' | 'AudioEncoder';

/** One `isConfigSupported` query. */
export interface CodecConfigQuery {
  readonly kind: Kind;
  readonly codec: string;
  readonly width?: number;
  readonly height?: number;
  readonly hardwareAcceleration?: HardwareAcceleration;
  readonly sampleRate?: number;
  readonly numberOfChannels?: number;
}

/** Outcome of one query; `supported` is `null` when the API threw (for example a missing description). */
export interface CodecConfigResult extends CodecConfigQuery {
  readonly supported: boolean | null;
  readonly error: SignalError | null;
}

const VIDEO_DECODE_CODECS = [
  'avc1.42001E',
  'avc1.640028',
  'avc1.640033',
  'hev1.1.6.L120.90',
  'hvc1.2.4.L153.B0',
  'vp8',
  'vp09.00.10.08',
  'vp09.02.10.10',
  'av01.0.08M.08',
  'av01.0.12M.10',
];
const VIDEO_ENCODE_CODECS = [
  'avc1.42001E',
  'avc1.640028',
  'hvc1.1.6.L120.90',
  'vp8',
  'vp09.00.10.08',
  'av01.0.08M.08',
];
const SIZES = [
  [1920, 1080],
  [3840, 2160],
] as const;
const ACCELERATION: readonly HardwareAcceleration[] = ['prefer-hardware', 'prefer-software'];
const AUDIO_DECODE_CODECS = [
  'opus',
  'mp4a.40.2',
  'mp4a.40.5',
  'mp3',
  'flac',
  'vorbis',
  'pcm-s16',
  'pcm-f32',
  'ulaw',
  'alaw',
];
const AUDIO_ENCODE_CODECS = ['opus', 'mp4a.40.2', 'flac', 'pcm-s16'];

const video = (
  kind: Kind,
  codecs: readonly string[],
  acceleration: readonly HardwareAcceleration[],
): CodecConfigQuery[] =>
  codecs.flatMap((codec) =>
    SIZES.flatMap(([width, height]) =>
      acceleration.map((hardwareAcceleration) => ({
        kind,
        codec,
        width,
        height,
        hardwareAcceleration,
      })),
    ),
  );

const audio = (kind: Kind, codecs: readonly string[]): CodecConfigQuery[] =>
  codecs.map((codec) => ({ kind, codec, sampleRate: 48000, numberOfChannels: 2 }));

/**
 * Every query in a fixed order (registry `params`): codec × resolution × acceleration preference.
 * Encoders are probed with `prefer-hardware` only: Chromium answers a software-encoder query by
 * instantiating the encoder (40–150 ms each), and software encoder support follows from the build.
 */
export const WEBCODECS_QUERIES: readonly CodecConfigQuery[] = [
  ...video('VideoDecoder', VIDEO_DECODE_CODECS, ACCELERATION),
  ...video('VideoEncoder', VIDEO_ENCODE_CODECS, ['prefer-hardware']),
  ...audio('AudioDecoder', AUDIO_DECODE_CODECS),
  ...audio('AudioEncoder', AUDIO_ENCODE_CODECS),
];

/** Encoder settings added to every encoder query (registry `params`). */
const VIDEO_ENCODER = { bitrate: 5_000_000, framerate: 30 } as const;
const AUDIO_ENCODER = { bitrate: 128_000 } as const;

/** Registry `params` of media.webcodecs. */
export const WEBCODECS_PARAMS = Object.freeze({
  queries: WEBCODECS_QUERIES,
  videoEncoder: VIDEO_ENCODER,
  audioEncoder: AUDIO_ENCODER,
});

function configOf(query: CodecConfigQuery): Record<string, unknown> {
  const { kind, ...config } = query;
  if (kind === 'VideoEncoder') return { ...config, ...VIDEO_ENCODER };
  if (kind === 'AudioEncoder') return { ...config, ...AUDIO_ENCODER };
  if (kind === 'VideoDecoder') {
    const { width, height, ...rest } = config;
    return { ...rest, codedWidth: width, codedHeight: height };
  }
  return config;
}

/** Raw value of media.webcodecs (catalog M2). `available` lists the interfaces this context exposes. */
export interface WebCodecsRaw {
  readonly available: Readonly<Record<Kind, boolean>>;
  readonly results: readonly CodecConfigResult[];
}

const KINDS: readonly Kind[] = ['VideoDecoder', 'VideoEncoder', 'AudioDecoder', 'AudioEncoder'];

export const webCodecsCollector: ParamCollector<WebCodecsRaw> = {
  id: 'media.webcodecs',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  requires: { secureContext: true },
  timeoutMs: EVENT_LOOP_TIMEOUT_MS,
  params: WEBCODECS_PARAMS,
  supports: (env) => KINDS.some((kind) => globalFunction(env.global, kind) !== null),
  async collect({ env }) {
    const available = Object.fromEntries(
      KINDS.map((kind) => [kind, globalFunction(env.global, kind) !== null]),
    ) as Record<Kind, boolean>;
    const queries = WEBCODECS_QUERIES.filter((query) => available[query.kind]);
    const outcomes = await settleAll(queries, async (query) => {
      const api = globalFunction<object>(env.global, query.kind);
      const check = readProp(api, 'isConfigSupported');
      if (typeof check !== 'function')
        throw new TypeError(`${query.kind}.isConfigSupported is missing`);
      return (check as (config: unknown) => Promise<unknown>).call(api, configOf(query));
    });
    return {
      available,
      results: outcomes.map(({ item, value, error }) => ({
        ...item,
        supported: error ? null : asBoolean(readProp(value, 'supported')),
        error,
      })),
    };
  },
};
