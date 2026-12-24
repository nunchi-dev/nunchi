import type { Collector } from '../../core/types.js';
import { acousticResponseCollector } from './acoustic-response.js';
import { audioCodecsCollector } from './codecs.js';
import { audioDecodeCollector } from './decode.js';
import { liveFftCollector } from './liveFftReplica.js';
import { livePropsCollector } from './liveProps.js';
import { micTrackCollector } from './mic-track.js';
import { offlineCompressorCollector } from './offlineClassic.js';
import { offlineVariantsCollector } from './offlineVariants.js';
import { speechVoicesCollector } from './voices.js';

export {
  ACOUSTIC_RESPONSE_GRANT,
  ACOUSTIC_RESPONSE_PARAMS,
  type AcousticResponseRaw,
  acousticResponseCollector,
} from './acoustic-response.js';
export { type AudioCodecsRaw, audioCodecsCollector } from './codecs.js';
export { type AudioDecodeRaw, audioDecodeCollector, type DecodedClip } from './decode.js';
export { type LiveFftRaw, liveFftCollector } from './liveFftReplica.js';
export { type LivePropsRaw, livePropsCollector } from './liveProps.js';
export { type MicTrackRaw, micTrackCollector } from './mic-track.js';
export { type OfflineCompressorRaw, offlineCompressorCollector } from './offlineClassic.js';
export {
  type OfflineVariant,
  type OfflineVariantsRaw,
  offlineVariantsCollector,
} from './offlineVariants.js';
export { type SpeechVoicesRaw, speechVoicesCollector, type VoiceRaw } from './voices.js';

/**
 * Audio collectors (catalog A1–A9) in registry order. The two that open a live AudioContext never
 * run before a user gesture: audio.live.props is T2 and audio.live.fft is T4 (research consent),
 * and both require user activation. audio.mic-track (A8) is T3: the runner starts it only once the
 * consent UI granted `microphone` (`collectAfterConsent`). Three run only in research mode (T4):
 * audio.live.fft, audio.decode (A3) and audio.acoustic-response (A9); the last also needs the
 * `microphone` grant, ACOUSTIC_RESPONSE_GRANT and user activation, because it plays a sound.
 */
export const audioCollectors: readonly Collector[] = [
  offlineCompressorCollector,
  offlineVariantsCollector,
  audioDecodeCollector,
  livePropsCollector,
  liveFftCollector,
  speechVoicesCollector,
  audioCodecsCollector,
  micTrackCollector,
  acousticResponseCollector,
];
