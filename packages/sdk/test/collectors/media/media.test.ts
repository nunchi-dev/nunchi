import { describe, expect, it, vi } from 'vitest';
import {
  CLEARKEY_QUERIES,
  DRM_QUERIES,
  emeCollector,
  PROMPT_WAIT_MS,
} from '../../../src/collectors/media/eme.js';
import { rtcCapabilitiesCollector } from '../../../src/collectors/media/rtcCapabilities.js';
import { sdpCollector } from '../../../src/collectors/media/sdp.js';
import {
  VIDEO_DECODING_QUERIES,
  videoCodecsCollector,
} from '../../../src/collectors/media/videoCodecs.js';
import { WEBCODECS_QUERIES, webCodecsCollector } from '../../../src/collectors/media/webcodecs.js';
import { runCollector, runCollectors } from '../../../src/core/runner.js';
import { fakeEnvironment } from '../../fake-env.js';
import { testContext } from '../_shared/context.js';
import { fakePeerClass } from './fake-rtc.js';

/** Desktop Chromium's Widevine caps: audio up to SW_SECURE_CRYPTO, video up to SW_SECURE_DECODE. */
const WIDEVINE_LEVELS = [
  'SW_SECURE_CRYPTO',
  'SW_SECURE_DECODE',
  'HW_SECURE_CRYPTO',
  'HW_SECURE_DECODE',
  'HW_SECURE_ALL',
];
const withinMax = (robustness: string | undefined, max: string) =>
  !robustness || WIDEVINE_LEVELS.indexOf(robustness) <= WIDEVINE_LEVELS.indexOf(max);

describe('media.eme (M3)', () => {
  const requests: Array<{ keySystem: string; config: MediaKeySystemConfiguration }> = [];
  /**
   * Follows Chromium's key system config selector: a configuration whose audio or video
   * capability exceeds the CDM's maximum for that media type is rejected as a whole.
   */
  const navigator = {
    requestMediaKeySystemAccess: async (
      keySystem: string,
      configs: MediaKeySystemConfiguration[],
    ) => {
      const config = configs[0] as MediaKeySystemConfiguration;
      requests.push({ keySystem, config });
      const unsupported = () => new DOMException('Unsupported keySystem', 'NotSupportedError');
      if (keySystem === 'com.widevine.alpha') {
        const audio = config.audioCapabilities?.[0]?.robustness;
        const video = config.videoCapabilities?.[0]?.robustness;
        if (!withinMax(audio, 'SW_SECURE_CRYPTO') || !withinMax(video, 'SW_SECURE_DECODE')) {
          throw unsupported();
        }
      } else if (keySystem !== 'org.w3.clearkey') {
        throw unsupported();
      }
      return { getConfiguration: () => ({ ...config, sessionTypes: ['temporary'] }) };
    },
  };

  it('is T3 behind the encrypted-media consent, since the request can prompt (review sdk-media-1)', () => {
    expect(emeCollector.tier).toBe('T3');
    expect(emeCollector.requires).toEqual({
      secureContext: true,
      permission: ['encrypted-media'],
    });
  });

  it('never runs below T3 or without the consent, so no key system is ever requested', async () => {
    requests.length = 0;
    const env = fakeEnvironment({ navigator, isSecureContext: true }, { isSecureContext: true });
    const t1 = await runCollectors([emeCollector], { env, context: 'window', consentTier: 'T1' });
    expect(t1.skipped).toEqual([{ id: 'media.eme', reason: 'consent' }]);
    const noGrant = await runCollectors([emeCollector], {
      env,
      context: 'window',
      consentTier: 'T3',
    });
    expect(noGrant.skipped).toEqual([{ id: 'media.eme', reason: 'permission' }]);
    expect(requests).toHaveLength(0);
    const granted = await runCollectors([emeCollector], {
      env,
      context: 'window',
      consentTier: 'T3',
      grantedPermissions: ['encrypted-media'],
    });
    expect(granted.results.map((result) => result.id)).toEqual(['media.eme']);
    expect(requests.length).toBeGreaterThan(0);
  });

  it('never asks for a distinctive identifier and never creates MediaKeys', async () => {
    requests.length = 0;
    const raw = await emeCollector.collect(testContext({ navigator }));
    expect(raw.commercialSkipped).toBe(false);
    expect(requests).toHaveLength(CLEARKEY_QUERIES.length + DRM_QUERIES.length);
    expect(requests.every((r) => r.config.distinctiveIdentifier === 'not-allowed')).toBe(true);
    const playready = raw.results.find((r) => r.keySystem === 'com.microsoft.playready');
    expect(playready?.supported).toBe(false);
    expect(playready?.error?.name).toBe('NotSupportedError');
  });

  it('probes each Widevine level on video only, so desktop SW_SECURE_DECODE is found (review sdk-media-2)', async () => {
    requests.length = 0;
    const raw = await emeCollector.collect(testContext({ navigator }));
    const supported = (label: string) => raw.results.find((r) => r.label === label)?.supported;
    expect(supported('widevine:SW_SECURE_CRYPTO')).toBe(true);
    expect(supported('widevine:SW_SECURE_DECODE')).toBe(true);
    expect(supported('widevine:HW_SECURE_CRYPTO')).toBe(false);
    expect(supported('widevine:HW_SECURE_ALL')).toBe(false);
    // Audio stays at the lowest Widevine level, and without a scheme, on every query.
    for (const { keySystem, config } of requests) {
      const audio = config.audioCapabilities?.[0];
      expect(audio?.robustness, keySystem).toBe(
        keySystem === 'com.widevine.alpha' ? 'SW_SECURE_CRYPTO' : '',
      );
      expect(audio?.encryptionScheme, keySystem).toBeUndefined();
    }
    const cbcs = requests.find((r) => r.config.videoCapabilities?.[0]?.encryptionScheme === 'cbcs');
    expect(cbcs?.config.videoCapabilities?.[0]?.robustness).toBe('SW_SECURE_CRYPTO');
  });

  it('waits for the visitor to answer the DRM prompt (review sdk-media-r2-1)', async () => {
    // Firefox for Android holds the request until the visitor answers "allow DRM-controlled
    // content"; a 3 s run gave up before a visitor could, and the answer was lost.
    vi.useFakeTimers();
    try {
      const access = { getConfiguration: () => ({ initDataTypes: ['cenc'] }) };
      const prompted = {
        requestMediaKeySystemAccess: () =>
          new Promise((resolve) => setTimeout(() => resolve(access), 8000)),
      };
      const env = fakeEnvironment(
        { navigator: prompted, InternalError: Error, isSecureContext: true },
        { isSecureContext: true },
      );
      const pending = runCollector(emeCollector, {
        env,
        context: 'window',
        consentTier: 'T3',
        grantedPermissions: ['encrypted-media'],
      });
      await vi.advanceTimersByTimeAsync(8000);
      const result = await pending;
      expect(result.ok).toBe(true);
      expect((result.raw as { results: unknown[] }).results).toEqual([
        expect.objectContaining({ keySystem: 'org.w3.clearkey', supported: true, error: null }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times the run out when the visitor never answers the only request, as in Gecko (review sdk-media-r3-1)', async () => {
    // Gecko asks for ClearKey only, so an ignored prompt leaves nothing observed. A normal return
    // gave ok: true with no data, which counts as collected and is not asked again for the TTL.
    vi.useFakeTimers();
    try {
      let asked = 0;
      const ignored = {
        requestMediaKeySystemAccess: () => {
          asked++;
          return new Promise(() => undefined);
        },
      };
      const env = fakeEnvironment(
        { navigator: ignored, InternalError: Error, isSecureContext: true },
        { isSecureContext: true },
      );
      const pending = runCollector(emeCollector, {
        env,
        context: 'window',
        consentTier: 'T3',
        grantedPermissions: ['encrypted-media'],
      });
      await vi.advanceTimersByTimeAsync(PROMPT_WAIT_MS);
      const result = await pending;
      expect(asked).toBe(1);
      expect(result).toMatchObject({
        id: 'media.eme',
        ok: false,
        timedOut: true,
        err: { name: 'TimeoutError', message: `media.eme exceeded ${PROMPT_WAIT_MS} ms` },
      });
      expect(result).not.toHaveProperty('raw');
    } finally {
      vi.useRealTimers();
    }
  });

  it('times the run out as well when no request of any key system is answered', async () => {
    vi.useFakeTimers();
    try {
      const ignored = { requestMediaKeySystemAccess: () => new Promise(() => undefined) };
      const env = fakeEnvironment(
        { navigator: ignored, isSecureContext: true },
        { isSecureContext: true },
      );
      const pending = runCollector(emeCollector, {
        env,
        context: 'window',
        consentTier: 'T3',
        grantedPermissions: ['encrypted-media'],
      });
      await vi.advanceTimersByTimeAsync(PROMPT_WAIT_MS);
      expect(await pending).toMatchObject({ ok: false, timedOut: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("records an unanswered prompt as its key system's TimeoutError and still returns the run", async () => {
    vi.useFakeTimers();
    try {
      const unanswered = {
        requestMediaKeySystemAccess: (keySystem: string) =>
          keySystem === 'org.w3.clearkey'
            ? new Promise(() => undefined)
            : Promise.reject(
                Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }),
              ),
      };
      const env = fakeEnvironment(
        { navigator: unanswered, isSecureContext: true },
        { isSecureContext: true },
      );
      const pending = runCollector(emeCollector, {
        env,
        context: 'window',
        consentTier: 'T3',
        grantedPermissions: ['encrypted-media'],
      });
      await vi.advanceTimersByTimeAsync(PROMPT_WAIT_MS);
      const result = await pending;
      expect(result.ok).toBe(true);
      const results = (result.raw as { results: Array<{ keySystem: string; error: unknown }> })
        .results;
      expect(results.find((r) => r.keySystem === 'org.w3.clearkey')).toMatchObject({
        supported: false,
        error: { name: 'TimeoutError' },
      });
      const others = results.filter((r) => r.keySystem !== 'org.w3.clearkey');
      expect(others).toHaveLength(DRM_QUERIES.length);
      for (const other of others) expect(other.error).toMatchObject({ name: 'NotSupportedError' });
      expect(PROMPT_WAIT_MS).toBeLessThan(emeCollector.timeoutMs);
      expect(emeCollector.timeoutMs).toBeGreaterThanOrEqual(30_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('probes only ClearKey in Gecko, where DRM requests can raise a notification bar', async () => {
    requests.length = 0;
    const raw = await emeCollector.collect(testContext({ navigator, InternalError: Error }));
    expect(raw.commercialSkipped).toBe(true);
    expect(requests.map((r) => r.keySystem)).toEqual(['org.w3.clearkey']);
  });
});

describe('media.webcodecs (M2)', () => {
  it('queries only the interfaces present and keeps thrown errors per configuration', async () => {
    const configs: unknown[] = [];
    const VideoDecoder = {
      isConfigSupported: async (config: { codec: string; codedWidth?: number }) => {
        configs.push(config);
        return { supported: config.codec.startsWith('avc1') };
      },
    };
    const AudioDecoder = {
      isConfigSupported: async (config: { codec: string }) => {
        if (config.codec === 'flac') throw new TypeError('description is required');
        return { supported: true };
      },
    };
    const raw = await webCodecsCollector.collect(
      testContext({
        VideoDecoder: Object.assign(() => undefined, VideoDecoder),
        AudioDecoder: Object.assign(() => undefined, AudioDecoder),
      }),
    );
    expect(raw.available).toEqual({
      VideoDecoder: true,
      VideoEncoder: false,
      AudioDecoder: true,
      AudioEncoder: false,
    });
    const expected = WEBCODECS_QUERIES.filter(
      (q) => q.kind === 'VideoDecoder' || q.kind === 'AudioDecoder',
    );
    expect(raw.results).toHaveLength(expected.length);
    expect(configs[0]).toEqual({
      codec: 'avc1.42001E',
      hardwareAcceleration: 'prefer-hardware',
      codedWidth: 1920,
      codedHeight: 1080,
    });
    const flac = raw.results.find((r) => r.kind === 'AudioDecoder' && r.codec === 'flac');
    expect(flac).toMatchObject({
      supported: null,
      error: { name: 'TypeError', message: 'description is required' },
    });
  });
});

describe('media.video-codecs (M1)', () => {
  it('runs decodingInfo for file and media-source playback, including HDR configurations', async () => {
    const seen: string[] = [];
    const global = {
      navigator: {
        mediaCapabilities: {
          decodingInfo: async (config: { type: string; video: { transferFunction?: string } }) => {
            seen.push(`${config.type}:${config.video.transferFunction ?? 'sdr'}`);
            return { supported: true, smooth: true, powerEfficient: true };
          },
          encodingInfo: async () => ({ supported: false, smooth: false, powerEfficient: false }),
        },
      },
    };
    const raw = await videoCodecsCollector.collect(testContext(global, { context: 'worker' }));
    expect(raw.canPlayType).toBeNull();
    expect(raw.decodingInfo).toHaveLength(VIDEO_DECODING_QUERIES.length);
    expect(seen).toContain('media-source:pq');
    expect(raw.encodingInfo?.every((r) => r.supported === false)).toBe(true);
  });
});

describe('media.rtc-capabilities (M4)', () => {
  it('keeps codec and header-extension order exactly as reported', async () => {
    const caps = {
      codecs: [
        { mimeType: 'video/VP8', clockRate: 90000 },
        { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'profile-level-id=42e01f' },
      ],
      headerExtensions: [{ uri: 'urn:ietf:params:rtp-hdrext:toffset' }],
    };
    const api = { getCapabilities: (kind: string) => (kind === 'video' ? caps : null) };
    const raw = await rtcCapabilitiesCollector.collect(
      testContext({ RTCRtpSender: api, RTCRtpReceiver: api }),
    );
    expect(raw.sender?.audio).toBeNull();
    expect(raw.sender?.video?.codecs.map((c) => c.mimeType)).toEqual(['video/VP8', 'video/H264']);
    expect(raw.receiver?.video?.codecs[1]).toEqual({
      mimeType: 'video/H264',
      clockRate: 90000,
      channels: null,
      sdpFmtpLine: 'profile-level-id=42e01f',
      scalabilityModes: null,
    });
  });
});

describe('media.sdp (M5)', () => {
  it('creates both offers without applying them and closes every connection', async () => {
    const { FakePeer, instances } = fakePeerClass();
    const raw = await sdpCollector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(raw.offers.map((offer) => [offer.name, offer.error])).toEqual([
      ['datachannel-av', null],
      ['transceivers-recvonly', null],
    ]);
    for (const offer of raw.offers) expect(offer.sdp).toContain('m=audio');
    // ThumbmarkJS getWebRTC without its ICE candidate pool (review sdk-media-3): no servers, an
    // unnamed data channel, legacy options. A positive pool would start gathering at once.
    const [thumbmark, own] = instances;
    expect(thumbmark?.configuration).toEqual({ iceServers: [] });
    expect(thumbmark?.channels).toEqual(['']);
    expect(thumbmark?.transceivers).toEqual([]);
    expect(thumbmark?.offerOptions).toEqual({
      offerToReceiveAudio: true,
      offerToReceiveVideo: true,
    });
    expect(own?.configuration).toBeUndefined();
    expect(own?.transceivers).toEqual([
      ['audio', 'recvonly'],
      ['video', 'recvonly'],
    ]);
    expect(own?.channels).toEqual(['nunchi']);
    expect(instances.map((peer) => peer.iceGatheringState)).toEqual(['new', 'new']);
    expect(instances.map((peer) => peer.applied)).toEqual([false, false]);
    expect(instances.every((peer) => peer.closed)).toBe(true);
    expect(raw.certificates.map((c) => [c.label, c.supported])).toEqual([
      ['ECDSA-P256', true],
      ['ECDSA-P384', true],
      ['RSASSA-PKCS1-v1_5-1024', false],
    ]);
    expect(raw.certificates[0]?.fingerprintAlgorithms).toEqual(['sha-256']);
  });

  it('opens no connection once the run is stopped', async () => {
    const { FakePeer, instances } = fakePeerClass({ offerDelayMs: 5 });
    const controller = new AbortController();
    const { signal } = controller;
    const pending = sdpCollector.collect(testContext({ RTCPeerConnection: FakePeer }, { signal }));
    expect(instances).toHaveLength(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(instances.map(({ closed }) => closed)).toEqual([true]);
  });

  it('keeps a failed offer as an error and still closes the connection', async () => {
    const { FakePeer, instances } = fakePeerClass({ failOffer: true });
    const raw = await sdpCollector.collect(testContext({ RTCPeerConnection: FakePeer }));
    expect(raw.offers.map((offer) => [offer.sdp, offer.error?.message])).toEqual([
      [null, 'offer failed'],
      [null, 'offer failed'],
    ]);
    expect(instances.every((peer) => peer.closed)).toBe(true);
  });

  it('writes registry params as plain JSON (no typed arrays)', () => {
    expect(JSON.parse(JSON.stringify(sdpCollector.params))).toEqual(sdpCollector.params);
  });
});
