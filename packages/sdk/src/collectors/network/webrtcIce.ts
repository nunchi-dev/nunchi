import { asNumber, asString, readProp } from '../../core/read.js';
import { finiteOrNull, type ParamCollector, within } from '../_shared/util.js';
import { PeerTracker, peerConnectionOf } from '../media/peer.js';

export interface IceCollectorOptions {
  /**
   * STUN/TURN servers for server-reflexive and relay candidates. Nunchi's own STUN service and its
   * address scheme belong to track W4 (`server/internal/stun`); until that is fixed, integrators
   * pass `RTCIceServer` objects here. Without servers only host candidates are gathered and nothing
   * is sent to a server (browsers may still register mDNS host names on the local link).
   */
  readonly iceServers?: readonly RTCIceServer[];
  /** Gathering stops after this many milliseconds even when it has not completed. */
  readonly gatherTimeoutMs?: number;
}

/** One gathered candidate: the attribute string plus the fields the browser parsed from it. */
export interface IceCandidateRaw {
  readonly candidate: string | null;
  readonly sdpMid: string | null;
  readonly sdpMLineIndex: number | null;
  readonly foundation: string | null;
  readonly component: string | null;
  readonly priority: number | null;
  /** Host candidates are usually mDNS names (`<uuid>.local`) unless media permission was granted. */
  readonly address: string | null;
  readonly protocol: string | null;
  readonly port: number | null;
  readonly type: string | null;
  readonly tcpType: string | null;
  readonly relatedAddress: string | null;
  readonly relatedPort: number | null;
  /** Milliseconds from `setLocalDescription` to this candidate. */
  readonly atMs: number | null;
}

/** Raw value of media.ice (catalog M6, client side). */
export interface IceRaw {
  /** STUN/TURN URLs used; credentials are never recorded. */
  readonly iceServers: readonly string[];
  readonly candidates: readonly IceCandidateRaw[];
  /** Empty-candidate events (per-section end-of-candidates markers); engines differ here. */
  readonly endOfCandidates: number;
  /** Gathering finished (end-of-candidates or `complete`) before the timeout. */
  readonly gatheringComplete: boolean;
  readonly gatheringMs: number | null;
  readonly iceGatheringState: string | null;
}

export const DEFAULT_GATHER_TIMEOUT_MS = 2000;

/** Label of the data channel that gives the offer an m-section to gather candidates for. */
const DATA_CHANNEL = 'nunchi';

function readCandidate(candidate: unknown, atMs: number): IceCandidateRaw {
  return {
    candidate: asString(readProp(candidate, 'candidate')),
    sdpMid: asString(readProp(candidate, 'sdpMid')),
    sdpMLineIndex: asNumber(readProp(candidate, 'sdpMLineIndex')),
    foundation: asString(readProp(candidate, 'foundation')),
    component: asString(readProp(candidate, 'component')),
    priority: asNumber(readProp(candidate, 'priority')),
    address: asString(readProp(candidate, 'address')),
    protocol: asString(readProp(candidate, 'protocol')),
    port: asNumber(readProp(candidate, 'port')),
    type: asString(readProp(candidate, 'type')),
    tcpType: asString(readProp(candidate, 'tcpType')),
    relatedAddress: asString(readProp(candidate, 'relatedAddress')),
    relatedPort: asNumber(readProp(candidate, 'relatedPort')),
    atMs: finiteOrNull(atMs),
  };
}

const serverUrls = (servers: readonly RTCIceServer[]): string[] =>
  servers.flatMap((server) => (Array.isArray(server.urls) ? server.urls : [server.urls]));

/**
 * ICE candidate gathering through a data-channel-only peer connection, closed when gathering ends.
 * Server-side STUN logs (W4) are matched to the session through the server-reflexive candidates.
 */
export function createIceCollector(options: IceCollectorOptions = {}): ParamCollector<IceRaw> {
  const iceServers = [...(options.iceServers ?? [])];
  const gatherTimeoutMs = options.gatherTimeoutMs ?? DEFAULT_GATHER_TIMEOUT_MS;
  const peers = new PeerTracker();
  return {
    id: 'media.ice',
    version: 1,
    tier: 'T1',
    stability: 'V',
    cost: 'medium',
    contexts: ['window'],
    timeoutMs: gatherTimeoutMs + 500,
    params: { iceServers: serverUrls(iceServers), gatherTimeoutMs, dataChannel: DATA_CHANNEL },
    supports: (env) => peerConnectionOf(env.global) !== null,
    async collect({ env, signal }) {
      const Peer = peerConnectionOf(env.global);
      if (!Peer) throw new Error('RTCPeerConnection is not available');
      const peer = peers.open(Peer, { iceServers });
      try {
        const candidates: IceCandidateRaw[] = [];
        let started = env.now();
        let endOfCandidates = 0;
        const gathered = new Promise<boolean>((resolve) => {
          peer.onicecandidate = (event) => {
            if (!event.candidate) {
              resolve(true);
            } else if (event.candidate.candidate === '') {
              // An empty candidate ends one media section's candidates (Firefox sends these).
              endOfCandidates++;
            } else {
              candidates.push(readCandidate(event.candidate, env.now() - started));
            }
          };
          peer.onicegatheringstatechange = () => {
            if (peer.iceGatheringState === 'complete') resolve(true);
          };
        });
        peer.createDataChannel(DATA_CHANNEL);
        const offer = await peer.createOffer();
        started = env.now();
        await peer.setLocalDescription(offer);
        const complete = await within(gathered, gatherTimeoutMs, false, signal);
        return {
          iceServers: serverUrls(iceServers),
          candidates,
          endOfCandidates,
          gatheringComplete: complete,
          gatheringMs: complete ? finiteOrNull(env.now() - started) : null,
          iceGatheringState: asString(readProp(peer, 'iceGatheringState')),
        };
      } finally {
        peer.onicecandidate = null;
        peer.onicegatheringstatechange = null;
        peers.close(peer);
      }
    },
    async cleanup() {
      peers.closeAll();
    },
  };
}

/** Default instance: host candidates only, until W4 defines the STUN endpoint. */
export const iceCollector: ParamCollector<IceRaw> = createIceCollector();
