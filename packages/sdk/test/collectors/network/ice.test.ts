import { describe, expect, it } from 'vitest';
import {
  createIceCollector,
  ICE_TIMEOUT_HEADROOM_MS,
  iceCollector,
} from '../../../src/collectors/network/webrtcIce.js';
import { runCollector, runCollectors } from '../../../src/core/runner.js';
import type { Collector } from '../../../src/core/types.js';
import { fakeEnvironment } from '../../fake-env.js';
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
    // The fake clock advances 5 ms per reading, so the budget must leave room for a few readings.
    const collector = createIceCollector({ gatherTimeoutMs: 200 });
    expect(collector.timeoutMs).toBe(200 + ICE_TIMEOUT_HEADROOM_MS);
    const raw = await collector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(raw.gatheringComplete).toBe(false);
    expect(raw.gatheringMs).toBeNull();
    expect(raw.candidates).toHaveLength(1);
    expect(instances.every((peer) => peer.closed)).toBe(true);
  });

  it('records each icecandidateerror by server URL and error only (reviews sdk-media-4, sdk-media-r2-2)', async () => {
    // Chromium puts the local socket's IP in `address`, only its last octet masked: the private
    // network that the host candidates' mDNS names hide.
    const { FakePeer } = fakePeerClass({
      candidates: [host],
      candidateErrors: [
        {
          url: 'turn:turn.lab.example:3478?transport=udp',
          errorCode: 486,
          errorText: 'Allocation Quota Reached',
          address: '192.168.1.x',
          port: 61234,
        },
      ],
    });
    const collector = createIceCollector({
      iceServers: [{ urls: 'turn:turn.lab.example:3478', username: 'u', credential: 'secret' }],
    });
    const raw = await collector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(raw.candidateErrors).toEqual([
      {
        url: 'turn:turn.lab.example:3478?transport=udp',
        errorCode: 486,
        errorText: 'Allocation Quota Reached',
      },
    ]);
    expect(JSON.stringify(raw)).not.toContain('192.168.1');
    expect(JSON.stringify(raw)).not.toContain('61234');
    expect(JSON.stringify(raw)).not.toContain('secret');
  });

  it('returns partial candidates through the runner when the offer is slow (review sdk-media-5)', async () => {
    // An offer that takes more than the old 500 ms headroom, gathering that never completes.
    const { FakePeer, instances } = fakePeerClass({
      candidates: [host],
      hang: true,
      offerDelayMs: 600,
    });
    const collector = createIceCollector({
      iceServers: [{ urls: 'stun:stun.lab.example:3478' }],
      gatherTimeoutMs: 1000,
    });
    const result = await runCollector(collector, {
      // A real clock: the deadline and the runner's timer must agree in wall-clock time.
      env: {
        ...fakeEnvironment({ RTCPeerConnection: FakePeer }),
        now: () => performance.now(),
      },
      context: 'window',
      consentTier: 'T1',
    });
    expect(result.ok).toBe(true);
    expect(result.timedOut ?? false).toBe(false);
    expect((result.raw as { candidates: unknown[] }).candidates).toHaveLength(1);
    expect((result.raw as { gatheringComplete: boolean }).gatheringComplete).toBe(false);
    expect(instances.every((peer) => peer.closed)).toBe(true);
  });

  it('still returns in time when a sibling collector delays its start (review sdk-media-5)', async () => {
    const { FakePeer } = fakePeerClass({ candidates: [host], hang: true });
    const collector = createIceCollector({ gatherTimeoutMs: 100 });
    // Synchronous work in a collector the runner starts first, as the font or canvas probes do.
    const busy: Collector = {
      id: 'render.mathml',
      version: 1,
      tier: 'T1',
      stability: 'S',
      cost: 'cheap',
      contexts: ['window'],
      timeoutMs: 5000,
      async collect() {
        // Longer than the former 1 s headroom: the runner's timer then came first and the
        // gathered candidates were dropped.
        const until = Date.now() + 1300;
        while (Date.now() < until) {
          // Busy wait: blocks the thread like a long synchronous layout pass.
        }
        return {};
      },
    };
    const report = await runCollectors([busy, collector], {
      env: fakeEnvironment({ RTCPeerConnection: FakePeer }),
      context: 'window',
      consentTier: 'T1',
    });
    const ice = report.results.find((result) => result.id === 'media.ice');
    expect(ICE_TIMEOUT_HEADROOM_MS).toBeGreaterThan(1300);
    expect(ice?.ok).toBe(true);
    const raw = ice?.raw as { candidates: unknown[] } | undefined;
    expect(raw?.candidates).toHaveLength(1);
  });

  it('gives up on an offer that never settles at the same deadline', async () => {
    const { FakePeer, instances } = fakePeerClass({ offerDelayMs: 10_000 });
    const collector = createIceCollector({ gatherTimeoutMs: 30 });
    const raw = await collector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(raw).toMatchObject({ candidates: [], gatheringComplete: false, gatheringMs: null });
    expect(instances[0]?.applied).toBe(false);
    expect(instances.every((peer) => peer.closed)).toBe(true);
  });
});
