import { readProp, stringArray } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';
import { settleAll } from '../_shared/util.js';
import { PeerTracker, peerConnectionOf } from './peer.js';

const peers = new PeerTracker();

/** Certificate algorithms tried with `RTCPeerConnection.generateCertificate` (registry `params`). */
export const CERTIFICATE_ALGORITHMS: ReadonlyArray<{
  readonly label: string;
  readonly algorithm: AlgorithmIdentifier | RsaHashedKeyGenParams | EcKeyGenParams;
}> = [
  { label: 'ECDSA-P256', algorithm: { name: 'ECDSA', namedCurve: 'P-256' } },
  { label: 'ECDSA-P384', algorithm: { name: 'ECDSA', namedCurve: 'P-384' } },
  {
    label: 'RSASSA-PKCS1-v1_5-1024',
    algorithm: {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 1024,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
  },
];

export interface CertificateResult {
  readonly label: string;
  readonly supported: boolean;
  readonly error: SignalError | null;
  /** Algorithms of `getFingerprints()`, e.g. `sha-256`. */
  readonly fingerprintAlgorithms: string[] | null;
}

/** Raw value of media.sdp (catalog M5). */
export interface SdpRaw {
  /**
   * The offer SDP exactly as created: codec order, fmtp, extmap and ICE options. It also holds
   * per-connection random values (session id, ICE credentials, DTLS fingerprint) that the server
   * normalizes away. No candidates are gathered, so it carries no addresses.
   */
  readonly sdp: string | null;
  readonly certificates: readonly CertificateResult[];
}

async function createOfferSdp(global: object): Promise<string | null> {
  const Peer = peerConnectionOf(global);
  if (!Peer) return null;
  const peer = peers.open(Peer);
  try {
    if (typeof peer.addTransceiver === 'function') {
      peer.addTransceiver('audio', { direction: 'recvonly' });
      peer.addTransceiver('video', { direction: 'recvonly' });
    }
    if (typeof peer.createDataChannel === 'function') peer.createDataChannel('nunchi');
    const offer = await peer.createOffer();
    return typeof offer.sdp === 'string' ? offer.sdp : null;
  } finally {
    peers.close(peer);
  }
}

async function certificates(global: object): Promise<CertificateResult[]> {
  const Peer = peerConnectionOf(global);
  const generate = readProp(Peer, 'generateCertificate');
  if (typeof generate !== 'function') return [];
  const outcomes = await settleAll(CERTIFICATE_ALGORITHMS, async ({ algorithm }) =>
    (generate as (algorithm: unknown) => Promise<unknown>).call(Peer, algorithm),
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

/** Creates (but never applies) an offer: no ICE gathering and no network traffic. */
export const sdpCollector: Collector<SdpRaw> = {
  id: 'media.sdp',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 2000,
  supports: (env) => peerConnectionOf(env.global) !== null,
  async collect({ env }) {
    const [sdp, certs] = await Promise.all([createOfferSdp(env.global), certificates(env.global)]);
    return { sdp, certificates: certs };
  },
  async cleanup() {
    peers.closeAll();
  },
};
