import { asNumber, asString, readProp, stringArray } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

export interface RtcCodecRaw {
  readonly mimeType: string | null;
  readonly clockRate: number | null;
  readonly channels: number | null;
  readonly sdpFmtpLine: string | null;
  readonly scalabilityModes: string[] | null;
}

export interface RtcHeaderExtensionRaw {
  readonly uri: string | null;
  readonly direction: string | null;
}

/** `RTCRtpCapabilities` in the order the engine reports them (the order is part of the signal). */
export interface RtcCapabilitiesRaw {
  readonly codecs: readonly RtcCodecRaw[];
  readonly headerExtensions: readonly RtcHeaderExtensionRaw[];
}

/** Raw value of media.rtc-capabilities (catalog M4). `null` marks a missing kind or interface. */
export interface RtcCapabilitiesSetRaw {
  readonly sender: {
    readonly audio: RtcCapabilitiesRaw | null;
    readonly video: RtcCapabilitiesRaw | null;
  } | null;
  readonly receiver: {
    readonly audio: RtcCapabilitiesRaw | null;
    readonly video: RtcCapabilitiesRaw | null;
  } | null;
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function capabilitiesOf(api: unknown, kind: 'audio' | 'video'): RtcCapabilitiesRaw | null {
  const getCapabilities = readProp(api, 'getCapabilities');
  if (typeof getCapabilities !== 'function') return null;
  let caps: unknown;
  try {
    caps = (getCapabilities as (kind: string) => unknown).call(api, kind);
  } catch {
    return null;
  }
  if (caps === null || caps === undefined) return null;
  return {
    codecs: list(readProp(caps, 'codecs')).map((codec) => ({
      mimeType: asString(readProp(codec, 'mimeType')),
      clockRate: asNumber(readProp(codec, 'clockRate')),
      channels: asNumber(readProp(codec, 'channels')),
      sdpFmtpLine: asString(readProp(codec, 'sdpFmtpLine')),
      scalabilityModes: stringArray(readProp(codec, 'scalabilityModes')),
    })),
    headerExtensions: list(readProp(caps, 'headerExtensions')).map((extension) => ({
      uri: asString(readProp(extension, 'uri')),
      direction: asString(readProp(extension, 'direction')),
    })),
  };
}

function side(global: object, name: 'RTCRtpSender' | 'RTCRtpReceiver') {
  const api = readProp(global, name);
  if (typeof readProp(api, 'getCapabilities') !== 'function') return null;
  return { audio: capabilitiesOf(api, 'audio'), video: capabilitiesOf(api, 'video') };
}

/** Static WebRTC codec capabilities; no peer connection is created. */
export const rtcCapabilitiesCollector: Collector<RtcCapabilitiesSetRaw> = {
  id: 'media.rtc-capabilities',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  supports: (env) =>
    typeof readProp(readProp(env.global, 'RTCRtpSender'), 'getCapabilities') === 'function',
  async collect({ env }) {
    return {
      sender: side(env.global, 'RTCRtpSender'),
      receiver: side(env.global, 'RTCRtpReceiver'),
    };
  },
};
