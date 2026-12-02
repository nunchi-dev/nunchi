import type { Collector } from '../../core/types.js';
import { emeCollector } from './eme.js';
import { rtcCapabilitiesCollector } from './rtcCapabilities.js';
import { sdpCollector } from './sdp.js';
import { videoCodecsCollector } from './videoCodecs.js';
import { webCodecsCollector } from './webcodecs.js';

export { type EmeRaw, emeCollector, type KeySystemResult } from './eme.js';
export type { CapabilityResult } from './mediaCapabilities.js';
export { type RtcCapabilitiesSetRaw, rtcCapabilitiesCollector } from './rtcCapabilities.js';
export { type CertificateResult, type SdpOfferRaw, type SdpRaw, sdpCollector } from './sdp.js';
export { type VideoCodecsRaw, videoCodecsCollector } from './videoCodecs.js';
export { type CodecConfigResult, type WebCodecsRaw, webCodecsCollector } from './webcodecs.js';

/** Media, DRM and WebRTC collectors (catalog M1–M5) in registry order. ICE (M6) is in network/. */
export const mediaCollectors: readonly Collector[] = [
  videoCodecsCollector,
  webCodecsCollector,
  emeCollector,
  rtcCapabilitiesCollector,
  sdpCollector,
];
