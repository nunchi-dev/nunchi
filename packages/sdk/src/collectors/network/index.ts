import type { Collector } from '../../core/types.js';
import { iceCollector } from './webrtcIce.js';

export {
  createIceCollector,
  DEFAULT_GATHER_TIMEOUT_MS,
  type IceCandidateRaw,
  type IceCollectorOptions,
  type IceRaw,
  iceCollector,
} from './webrtcIce.js';

/**
 * Client-side network probes. media.ice (catalog M6) is registered under the media category but
 * lives here with the other probes that send packets (plan §7.1). The default instance gathers host
 * candidates only; pass STUN servers with `createIceCollector` once W4 publishes the endpoint.
 */
export const networkCollectors: readonly Collector[] = [iceCollector];
