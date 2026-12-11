import { readProp, stringArray } from '../../core/read.js';
import type { SignalError } from '../../core/types.js';
import {
  EVENT_LOOP_TIMEOUT_MS,
  errorOf,
  type ParamCollector,
  settleAll,
  stopIfAborted,
} from '../_shared/util.js';
import { type PeerConnectionCtor, PeerTracker, peerConnectionOf } from './peer.js';

const peers = new PeerTracker();

/**
 * Offers created by media.sdp (registry `params.offers`). `datachannel-av` is the offer of
 * ThumbmarkJS 1.13.0 `getWebRTC` (MIT, Copyright (c) 2024 Ilkka), the input of W9's adapter
 * (docs/proposals/W9-contract.md §2); `transceivers-recvonly` is W2's own offer.
 *
 * ThumbmarkJS also sets `iceCandidatePoolSize: 1`; W2 leaves it out. A positive pool makes
 * libwebrtc (Chromium, WebKit) start gathering in the RTCPeerConnection constructor, which binds
 * host ports and announces mDNS names on the local network, and the offer SDP does not depend on
 * it (review sdk-media-3). Without a pool and without `setLocalDescription`, no candidate is ever
 * gathered.
 */
export const SDP_OFFERS = [
  {
    name: 'datachannel-av',
    configuration: { iceServers: [] },
    dataChannel: '',
    offerOptions: { offerToReceiveAudio: true, offerToReceiveVideo: true },
  },
  {
    name: 'transceivers-recvonly',
    transceivers: ['audio', 'video'],
    dataChannel: 'nunchi',
  },
] as const;

type OfferSpec = (typeof SDP_OFFERS)[number];

/**
 * Certificate algorithms tried with `RTCPeerConnection.generateCertificate` (registry `params`).
 * `publicExponent` is written as an array and passed as a `Uint8Array`.
 */
export const CERTIFICATE_ALGORITHMS = [
  { label: 'ECDSA-P256', algorithm: { name: 'ECDSA', namedCurve: 'P-256' } },
  { label: 'ECDSA-P384', algorithm: { name: 'ECDSA', namedCurve: 'P-384' } },
  {
    label: 'RSASSA-PKCS1-v1_5-1024',
    algorithm: {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 1024,
      publicExponent: [1, 0, 1],
      hash: 'SHA-256',
    },
  },
] as const;

/** Registry `params` of media.sdp. */
export const SDP_PARAMS = Object.freeze({
  offers: SDP_OFFERS,
  certificates: CERTIFICATE_ALGORITHMS,
});

export interface SdpOfferRaw {
  readonly name: OfferSpec['name'];
  /**
   * The offer SDP exactly as created: codec order, fmtp, extmap and ICE options. It also holds
   * per-connection random values (session id, ICE credentials, DTLS fingerprint) that the server
   * normalizes away. The offer is never applied, so it carries no candidates or addresses.
   */
  readonly sdp: string | null;
  readonly error: SignalError | null;
}

export interface CertificateResult {
  readonly label: string;
  readonly supported: boolean;
  readonly error: SignalError | null;
  /** Algorithms of `getFingerprints()`, e.g. `sha-256`. */
  readonly fingerprintAlgorithms: string[] | null;
}

/** Raw value of media.sdp (catalog M5). */
export interface SdpRaw {
  /** One entry per `params.offers` spec, in order. */
  readonly offers: readonly SdpOfferRaw[];
  readonly certificates: readonly CertificateResult[];
}

async function createOffer(Peer: PeerConnectionCtor, spec: OfferSpec): Promise<SdpOfferRaw> {
  let peer: RTCPeerConnection | null = null;
  try {
    peer = 'configuration' in spec ? peers.open(Peer, { iceServers: [] }) : peers.open(Peer);
    if ('transceivers' in spec && typeof peer.addTransceiver === 'function') {
      for (const kind of spec.transceivers) peer.addTransceiver(kind, { direction: 'recvonly' });
    }
    if (typeof peer.createDataChannel === 'function') peer.createDataChannel(spec.dataChannel);
    const offer = await ('offerOptions' in spec
      ? peer.createOffer({ ...spec.offerOptions })
      : peer.createOffer());
    return { name: spec.name, sdp: typeof offer.sdp === 'string' ? offer.sdp : null, error: null };
  } catch (error) {
    return { name: spec.name, sdp: null, error: errorOf(error) };
  } finally {
    if (peer) peers.close(peer);
  }
}

const algorithmOf = (algorithm: (typeof CERTIFICATE_ALGORITHMS)[number]['algorithm']) =>
  'publicExponent' in algorithm
    ? { ...algorithm, publicExponent: new Uint8Array(algorithm.publicExponent) }
    : algorithm;

async function certificates(global: object): Promise<CertificateResult[]> {
  const Peer = peerConnectionOf(global);
  const generate = readProp(Peer, 'generateCertificate');
  if (typeof generate !== 'function') return [];
  const outcomes = await settleAll(CERTIFICATE_ALGORITHMS, async ({ algorithm }) =>
    (generate as (algorithm: unknown) => Promise<unknown>).call(Peer, algorithmOf(algorithm)),
  );
  return outcomes.map(({ item, value, error }) => {
    const getFingerprints = readProp(value, 'getFingerprints');
    const fingerprints =
      typeof getFingerprints === 'function'
        ? (getFingerprints as () => unknown).call(value)
        : undefined;
    return {
      label: item.label,
      supported: error === null,
      error,
      fingerprintAlgorithms: Array.isArray(fingerprints)
        ? stringArray(fingerprints.map((fingerprint) => readProp(fingerprint, 'algorithm')))
        : null,
    };
  });
}

/** Creates (but never applies) offers, one peer connection at a time, each closed at once. */
export const sdpCollector: ParamCollector<SdpRaw> = {
  id: 'media.sdp',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: EVENT_LOOP_TIMEOUT_MS,
  params: SDP_PARAMS,
  supports: (env) => peerConnectionOf(env.global) !== null,
  async collect({ env, signal }) {
    const Peer = peerConnectionOf(env.global);
    if (!Peer) throw new Error('RTCPeerConnection is not available');
    const offersDone = (async () => {
      const offers: SdpOfferRaw[] = [];
      for (const spec of SDP_OFFERS) {
        stopIfAborted(signal);
        offers.push(await createOffer(Peer, spec));
      }
      return offers;
    })();
    const [offers, certs] = await Promise.all([offersDone, certificates(env.global)]);
    return { offers, certificates: certs };
  },
  async cleanup() {
    peers.closeAll();
  },
};
