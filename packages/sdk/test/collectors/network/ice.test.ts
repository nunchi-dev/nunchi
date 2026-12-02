import { describe, expect, it } from 'vitest';
import { createIceCollector, iceCollector } from '../../../src/collectors/network/webrtcIce.js';
import { testContext } from '../_shared/context.js';
import { fakePeerClass } from '../media/fake-rtc.js';

const host = {
  candidate: 'candidate:1 1 udp 2122260223 3f0b5c2a.local 54321 typ host generation 0',
  sdpMid: '0',
  sdpMLineIndex: 0,
  foundation: '1',
  component: 'rtp',
  priority: 2122260223,
  address: '3f0b5c2a.local',
  protocol: 'udp',
  port: 54321,
  type: 'host',
};

describe('media.ice (M6, client side)', () => {
  it('gathers host candidates without any server by default and closes the connection', async () => {
    const { FakePeer, instances } = fakePeerClass({ candidates: [host] });
    const raw = await iceCollector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(instances[0]?.configuration).toEqual({ iceServers: [] });
    expect(instances[0]?.channels).toEqual(['nunchi']);
    expect(raw.iceServers).toEqual([]);
    expect(raw.gatheringComplete).toBe(true);
    expect(raw.candidates).toHaveLength(1);
    expect(raw.candidates[0]).toMatchObject({
      address: '3f0b5c2a.local',
      port: 54321,
      type: 'host',
      relatedAddress: null,
    });
    expect(instances.every((peer) => peer.closed)).toBe(true);
  });

  it('counts empty end-of-candidates events instead of recording them as candidates', async () => {
    const { FakePeer } = fakePeerClass({ candidates: [host, { candidate: '', sdpMid: '0' }] });
    const raw = await iceCollector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(raw.candidates).toHaveLength(1);
    expect(raw.endOfCandidates).toBe(1);
  });

  it('uses configured STUN servers but never records their credentials', async () => {
    const { FakePeer, instances } = fakePeerClass({ candidates: [] });
    const collector = createIceCollector({
      iceServers: [
        { urls: 'stun:stun.lab.example:3478' },
        { urls: ['turn:turn.lab.example:3478'], username: 'u', credential: 'secret' },
      ],
    });
    const raw = await collector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(instances[0]?.configuration?.iceServers).toHaveLength(2);
    expect(raw.iceServers).toEqual(['stun:stun.lab.example:3478', 'turn:turn.lab.example:3478']);
    expect(JSON.stringify(raw)).not.toContain('secret');
  });

  it('stops at the gathering timeout and still closes the connection', async () => {
    const { FakePeer, instances } = fakePeerClass({ candidates: [host], hang: true });
    const collector = createIceCollector({ gatherTimeoutMs: 20 });
    expect(collector.timeoutMs).toBe(520);
    const raw = await collector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(raw.gatheringComplete).toBe(false);
    expect(raw.gatheringMs).toBeNull();
    expect(raw.candidates).toHaveLength(1);
    expect(instances.every((peer) => peer.closed)).toBe(true);
  });
});
