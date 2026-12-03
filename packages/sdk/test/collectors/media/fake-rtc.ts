/** A scripted RTCPeerConnection for unit tests; real engines run in test/browser. */
export interface FakePeerOptions {
  /** Candidates emitted after setLocalDescription, then end-of-candidates unless `hang` is set. */
  readonly candidates?: readonly Record<string, unknown>[];
  /** `icecandidateerror` events emitted after the candidates. */
  readonly candidateErrors?: readonly Record<string, unknown>[];
  readonly hang?: boolean;
  readonly failOffer?: boolean;
  /** createOffer resolves after this many milliseconds. */
  readonly offerDelayMs?: number;
}

export function fakePeerClass(options: FakePeerOptions = {}) {
  const instances: FakePeer[] = [];
  class FakePeer {
    onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
    onicecandidateerror: ((event: unknown) => void) | null = null;
    onicegatheringstatechange: (() => void) | null = null;
    /** setLocalDescription was called (it starts ICE gathering). */
    applied = false;
    iceGatheringState = 'new';
    closed = false;
    readonly transceivers: Array<[string, string]> = [];
    readonly channels: string[] = [];
    offerOptions: unknown = undefined;

    constructor(readonly configuration?: RTCConfiguration) {
      instances.push(this);
    }

    static async generateCertificate(algorithm: { name: string }) {
      if (algorithm.name !== 'ECDSA') {
        throw new DOMException('unsupported', 'NotSupportedError');
      }
      return { getFingerprints: () => [{ algorithm: 'sha-256', value: '00' }] };
    }

    addTransceiver(kind: string, init: { direction: string }) {
      this.transceivers.push([kind, init.direction]);
    }

    createDataChannel(label: string) {
      this.channels.push(label);
      return {};
    }

    async createOffer(offerOptions?: unknown) {
      this.offerOptions = offerOptions;
      if (options.offerDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.offerDelayMs));
      }
      if (options.failOffer) throw new DOMException('offer failed', 'OperationError');
      return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' };
    }

    async setLocalDescription() {
      this.applied = true;
      this.iceGatheringState = 'gathering';
      setTimeout(() => {
        for (const candidate of options.candidates ?? []) this.onicecandidate?.({ candidate });
        for (const error of options.candidateErrors ?? []) this.onicecandidateerror?.(error);
        if (options.hang) return;
        this.iceGatheringState = 'complete';
        this.onicecandidate?.({ candidate: null });
        this.onicegatheringstatechange?.();
      }, 2);
    }

    close() {
      this.closed = true;
    }
  }
  return { FakePeer, instances };
}
