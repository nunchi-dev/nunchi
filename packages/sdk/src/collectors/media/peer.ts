import { globalFunction } from '../_shared/util.js';

export type PeerConnectionCtor = new (configuration?: RTCConfiguration) => RTCPeerConnection;

export function peerConnectionOf(global: object): PeerConnectionCtor | null {
  return globalFunction(global, 'RTCPeerConnection', 'webkitRTCPeerConnection');
}

/**
 * Peer connections one collector opened and has not closed yet. Each collector owns a tracker:
 * runs close their connection in a `finally`, and `closeAll()` in `cleanup()` is the safety net
 * for timeouts. Collectors run concurrently, so a tracker never closes another collector's peers.
 */
export class PeerTracker {
  readonly #open = new Set<RTCPeerConnection>();

  open(Ctor: PeerConnectionCtor, configuration?: RTCConfiguration): RTCPeerConnection {
    const peer = configuration ? new Ctor(configuration) : new Ctor();
    this.#open.add(peer);
    return peer;
  }

  close(peer: RTCPeerConnection): void {
    try {
      peer.close();
    } catch {
      // Already closed.
    }
    this.#open.delete(peer);
  }

  closeAll(): void {
    for (const peer of [...this.#open]) this.close(peer);
  }
}
