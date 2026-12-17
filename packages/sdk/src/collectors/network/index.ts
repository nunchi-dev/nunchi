import type { Collector } from '../../core/types.js';
import { iceCollector } from './webrtcIce.js';

export {
  createIceCollector,
  DEFAULT_GATHER_TIMEOUT_MS,
  ICE_TIMEOUT_HEADROOM_MS,
  type IceCandidateErrorRaw,
  type IceCandidateRaw,
  type IceCollectorOptions,
  type IceRaw,
  iceCollector,
} from './webrtcIce.js';

/**
 * Client-side network probes. media.ice (catalog M6) is registered under the media category but
 * lives here with the other probes that send packets (plan §7.1). These are not part of the default
 * `collectors`: a page opts in by passing them, because they connect to servers outside the page
 * and media.ice can show an address that a VPN or proxy hides (see the SDK README). The default
 * instance gathers host candidates only. When the collection plan carries `iceServers`, `collect()`
 * swaps in `createIceCollector` with them (`withIceServers`).
 */
export const networkCollectors: readonly Collector[] = [iceCollector];
