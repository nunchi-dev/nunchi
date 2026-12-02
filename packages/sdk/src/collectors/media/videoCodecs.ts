import { EVENT_LOOP_TIMEOUT_MS, type ParamCollector } from '../_shared/util.js';
import {
  type CapabilityQuery,
  type CapabilityResult,
  canPlayTypes,
  mediaCapabilities,
  sourceSupport,
} from './mediaCapabilities.js';

/** Video MIME types probed with `canPlayType` and `isTypeSupported` (registry `params.types`). */
export const VIDEO_TYPES: readonly string[] = [
  'video/mp4; codecs="avc1.42E01E"',
  'video/mp4; codecs="avc1.4D401E"',
  'video/mp4; codecs="avc1.640028"',
  'video/mp4; codecs="avc1.640033"',
  'video/mp4; codecs="hvc1.1.6.L93.B0"',
  'video/mp4; codecs="hev1.1.6.L93.B0"',
  'video/mp4; codecs="hvc1.2.4.L153.B0"',
  'video/webm; codecs="vp8"',
  'video/webm; codecs="vp9"',
  'video/webm; codecs="vp09.00.10.08"',
  'video/webm; codecs="vp09.02.10.10.01.09.16.09.01"',
  'video/mp4; codecs="vp09.00.10.08"',
  'video/webm; codecs="av01.0.04M.08"',
  'video/mp4; codecs="av01.0.04M.08"',
  'video/mp4; codecs="av01.0.08M.10.0.110.09.16.09.0"',
  'video/mp4; codecs="dvh1.05.06"',
  'video/mp4; codecs="dvhe.05.06"',
  'video/mp4; codecs="dvh1.08.07"',
  'video/mp4; codecs="dav1.10.06"',
  'video/ogg; codecs="theora"',
  'video/mp4; codecs="mp4v.20.8"',
  'video/3gpp',
  'video/quicktime',
  'video/x-matroska',
  'video/mp2t; codecs="avc1.42E01E,mp4a.40.2"',
  'application/vnd.apple.mpegurl',
  'application/x-mpegURL',
  'application/dash+xml',
];

const decoding = (
  label: string,
  type: MediaDecodingType,
  contentType: string,
  width: number,
  height: number,
  framerate: number,
  bitrate: number,
  hdr?: Pick<VideoConfiguration, 'colorGamut' | 'transferFunction' | 'hdrMetadataType'>,
): CapabilityQuery => ({
  label: `${label}@${type}`,
  config: { type, video: { contentType, width, height, framerate, bitrate, ...hdr } },
});

const DECODING_CONFIGS = [
  ['h264-high-1080p30', 'video/mp4; codecs="avc1.640028"', 1920, 1080, 30, 8_000_000],
  ['h264-high-2160p60', 'video/mp4; codecs="avc1.640033"', 3840, 2160, 60, 40_000_000],
  ['hevc-main-1080p30', 'video/mp4; codecs="hvc1.1.6.L120.90"', 1920, 1080, 30, 6_000_000],
  ['vp8-720p30', 'video/webm; codecs="vp8"', 1280, 720, 30, 2_500_000],
  ['vp9-p0-2160p60', 'video/webm; codecs="vp09.00.51.08"', 3840, 2160, 60, 30_000_000],
  ['av1-main-1080p30', 'video/mp4; codecs="av01.0.08M.08"', 1920, 1080, 30, 5_000_000],
  ['av1-main-2160p60', 'video/mp4; codecs="av01.0.13M.08"', 3840, 2160, 60, 25_000_000],
] as const;

const HDR_PQ = {
  colorGamut: 'rec2020',
  transferFunction: 'pq',
  hdrMetadataType: 'smpteSt2086',
} as const satisfies Pick<
  VideoConfiguration,
  'colorGamut' | 'transferFunction' | 'hdrMetadataType'
>;

const HDR_CONFIGS = [
  ['hevc-main10-2160p-pq', 'video/mp4; codecs="hvc1.2.4.L153.B0"', 3840, 2160, 30, 25_000_000],
  [
    'vp9-p2-2160p-pq',
    'video/webm; codecs="vp09.02.51.10.01.09.16.09.00"',
    3840,
    2160,
    30,
    25_000_000,
  ],
  [
    'av1-main10-2160p-pq',
    'video/mp4; codecs="av01.0.12M.10.0.110.09.16.09.0"',
    3840,
    2160,
    30,
    20_000_000,
  ],
  // No Dolby Vision here: Chromium builds without it log "Failed to parse video contentType" for
  // every decodingInfo query (plan §7.5). canPlayType and isTypeSupported cover it silently.
] as const;

/** `decodingInfo` queries for `file` and `media-source` playback (registry `params.decoding`). */
export const VIDEO_DECODING_QUERIES: readonly CapabilityQuery[] = (
  ['file', 'media-source'] as const
).flatMap((type) => [
  ...DECODING_CONFIGS.map(([label, contentType, width, height, fps, bitrate]) =>
    decoding(label, type, contentType, width, height, fps, bitrate),
  ),
  ...HDR_CONFIGS.map(([label, contentType, width, height, fps, bitrate]) =>
    decoding(label, type, contentType, width, height, fps, bitrate, HDR_PQ),
  ),
]);

const encoding = (
  label: string,
  type: MediaEncodingType,
  contentType: string,
): CapabilityQuery => ({
  label: `${label}@${type}`,
  config: {
    type,
    video: { contentType, width: 1280, height: 720, framerate: 30, bitrate: 2_500_000 },
  },
});

/** `encodingInfo` queries for MediaRecorder (`record`) and WebRTC (`webrtc`) at 720p30. */
export const VIDEO_ENCODING_QUERIES: readonly CapabilityQuery[] = [
  encoding('vp8', 'record', 'video/webm; codecs="vp8"'),
  encoding('vp9', 'record', 'video/webm; codecs="vp09.00.10.08"'),
  encoding('h264', 'record', 'video/mp4; codecs="avc1.42E01E"'),
  encoding('av1', 'record', 'video/mp4; codecs="av01.0.04M.08"'),
  encoding('vp8', 'webrtc', 'video/VP8'),
  encoding('vp9', 'webrtc', 'video/VP9'),
  encoding('h264', 'webrtc', 'video/H264'),
  encoding('av1', 'webrtc', 'video/AV1'),
];

/** Raw value of media.video-codecs (catalog M1). `null` marks an API this context lacks. */
export interface VideoCodecsRaw {
  readonly canPlayType: Record<string, string | null> | null;
  readonly mediaSource: Record<string, boolean | null> | null;
  readonly managedMediaSource: Record<string, boolean | null> | null;
  /** supported / smooth / powerEfficient (hardware decoding) per configuration. */
  readonly decodingInfo: readonly CapabilityResult[] | null;
  readonly encodingInfo: readonly CapabilityResult[] | null;
}

/** Registry `params` of media.video-codecs. */
export const VIDEO_CODECS_PARAMS = Object.freeze({
  types: VIDEO_TYPES,
  decoding: VIDEO_DECODING_QUERIES,
  encoding: VIDEO_ENCODING_QUERIES,
});

export const videoCodecsCollector: ParamCollector<VideoCodecsRaw> = {
  id: 'media.video-codecs',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: EVENT_LOOP_TIMEOUT_MS,
  params: VIDEO_CODECS_PARAMS,
  async collect({ env }) {
    const [decodingInfo, encodingInfo] = await Promise.all([
      mediaCapabilities(env.global, 'decodingInfo', VIDEO_DECODING_QUERIES),
      mediaCapabilities(env.global, 'encodingInfo', VIDEO_ENCODING_QUERIES),
    ]);
    return {
      canPlayType: canPlayTypes(env.global, 'video', VIDEO_TYPES),
      mediaSource: sourceSupport(env.global, 'MediaSource', VIDEO_TYPES),
      managedMediaSource: sourceSupport(env.global, 'ManagedMediaSource', VIDEO_TYPES),
      decodingInfo,
      encodingInfo,
    };
  },
};
