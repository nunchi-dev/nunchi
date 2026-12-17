import { asNumber, asString, readProp } from '../../core/read.js';
import {
  EVENT_LOOP_TIMEOUT_MS,
  finiteOrNull,
  type ParamCollector,
  within,
} from '../_shared/util.js';
import { PeerTracker, peerConnectionOf } from '../media/peer.js';

export interface IceCollectorOptions {
  /**
   * STUN/TURN servers for server-reflexive and relay candidates. A page normally leaves this to
   * the collection plan: when the plan carries `iceServers` (the deployment's STUN and TURN
   * service, `server/internal/stun`), `collect()` builds the collector with them
   * (`withIceServers`). Without servers only host candidates are gathered and nothing is sent to a
   * server (browsers may still register mDNS host names on the local link).
   */
  readonly iceServers?: readonly RTCIceServer[];
  /**
   * The collector returns at most this many milliseconds after it starts, with the candidates
   * gathered so far, whether gathering completed or not (offer creation counts against it too).
   */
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

/**
 * One `icecandidateerror` event: a STUN or TURN server that answered with an error or did not
 * answer. Nunchi's TURN probe refuses allocations with 486 by design (nunchi-dev/nunchi#44, W4),
 * so this is the client half of that probe, and the server URL and the error are all it needs.
 * The event's `address` and `port` are never recorded: Chromium fills `address` with the local
 * socket's IP with only its last IPv4 octet masked ('192.168.1.x'), the private network that the
 * mDNS host candidates hide (review sdk-media-r2-2). Credentials are never recorded either.
 */
export interface IceCandidateErrorRaw {
  /** The STUN or TURN URL that failed, as the event names it. */
  readonly url: string | null;
  readonly errorCode: number | null;
  readonly errorText: string | null;
}

/** Raw value of media.ice (catalog M6, client side). */
export interface IceRaw {
  /** STUN/TURN URLs used; credentials are never recorded. */
  readonly iceServers: readonly string[];
  readonly candidates: readonly IceCandidateRaw[];
  /** `icecandidateerror` events in arrival order. */
  readonly candidateErrors: readonly IceCandidateErrorRaw[];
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

function readCandidateError(event: unknown): IceCandidateErrorRaw {
  return {
    url: asString(readProp(event, 'url')),
    errorCode: asNumber(readProp(event, 'errorCode')),
    errorText: asString(readProp(event, 'errorText')),
  };
}

/**
 * Headroom of the runner's timeout over the gather deadline. When it was set, the runner's timer
 * started before collect() did, so the synchronous work of the collectors started ahead of this one
 * (3–8 s of main-thread work for the T1 set in a cold Firefox under CPU load) could outrun 1 s
 * of headroom, and the runner then dropped the gathered candidates (review sdk-media-5). The
 * runner now starts the limit as collect() is called and passes it as `CollectContext.deadline`
 * (#59), so both deadlines count from the same moment and the gather deadline always comes first.
 * The headroom stays, as the registry's `timeoutMs`: it covers a main thread that is blocked when
 * gathering ends, before the collector can return.
 */
export const ICE_TIMEOUT_HEADROOM_MS = EVENT_LOOP_TIMEOUT_MS;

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
    timeoutMs: gatherTimeoutMs + ICE_TIMEOUT_HEADROOM_MS,
    params: { iceServers: serverUrls(iceServers), gatherTimeoutMs, dataChannel: DATA_CHANNEL },
    supports: (env) => peerConnectionOf(env.global) !== null,
    async collect({ env, signal }) {
      const Peer = peerConnectionOf(env.global);
      if (!Peer) throw new Error('RTCPeerConnection is not available');
      // One deadline for offer creation and gathering, anchored at the start of collect(), so
      // that the collector returns its partial result before the runner's timeout (review
      // sdk-media-5).
      const deadline = env.now() + gatherTimeoutMs;
      const remaining = () => Math.max(0, deadline - env.now());
      const peer = peers.open(Peer, { iceServers });
      try {
        const candidates: IceCandidateRaw[] = [];
        const candidateErrors: IceCandidateErrorRaw[] = [];
        let started = env.now();
        let endOfCandidates = 0;
        peer.onicecandidateerror = (event) => {
          candidateErrors.push(readCandidateError(event));
        };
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
        const applied = await within(
          (async () => {
            const offer = await peer.createOffer();
            started = env.now();
            await peer.setLocalDescription(offer);
            return true;
          })(),
          remaining(),
          false,
          signal,
        );
        const complete = applied ? await within(gathered, remaining(), false, signal) : false;
        return {
          iceServers: serverUrls(iceServers),
          candidates,
          candidateErrors,
          endOfCandidates,
          gatheringComplete: complete,
          gatheringMs: complete ? finiteOrNull(env.now() - started) : null,
          iceGatheringState: asString(readProp(peer, 'iceGatheringState')),
        };
      } finally {
        peer.onicecandidate = null;
        peer.onicecandidateerror = null;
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
