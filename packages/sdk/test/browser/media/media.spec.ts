import { expect, test } from '../harness.js';
import { availableApis, FIXTURE, runInPage, runInWorker } from '../w2.js';

test.beforeEach(async ({ page }) => {
  // Records how pages build peer connections and whether any is applied (ICE gathering).
  await page.addInitScript(() => {
    const scope = window as unknown as Record<string, unknown>;
    const Peer = scope.RTCPeerConnection as
      | (new (
          config?: RTCConfiguration,
        ) => RTCPeerConnection)
      | undefined;
    if (typeof Peer !== 'function') return;
    const peers: Array<{ pool: number | null; applied: boolean }> = [];
    scope.__peers = peers;
    scope.RTCPeerConnection = new Proxy(Peer, {
      construct(target, args, newTarget) {
        const config = args[0] as RTCConfiguration | undefined;
        const entry = { pool: config?.iceCandidatePoolSize ?? null, applied: false };
        peers.push(entry);
        const peer = Reflect.construct(target, args, newTarget) as RTCPeerConnection;
        const apply = peer.setLocalDescription.bind(peer);
        peer.setLocalDescription = ((description?: RTCLocalSessionDescriptionInit) => {
          entry.applied = true;
          return apply(description);
        }) as typeof peer.setLocalDescription;
        return peer;
      },
    });
  });
  await page.goto(FIXTURE);
});

test('media collectors run in a window or report unsupported', async ({ page }, testInfo) => {
  const apis = await availableApis(page);
  const report = await runInPage(page, [
    'media.video-codecs',
    'media.webcodecs',
    'media.eme',
    'media.rtc-capabilities',
    'media.sdp',
  ]);
  testInfo.annotations.push({ type: 'skipped', description: JSON.stringify(report.skipped) });
  for (const result of report.results) expect(result.err, result.id).toBeNull();
  // EME can raise browser UI, so T1 never requests a key system (review sdk-media-1).
  for (const skipped of report.skipped) {
    expect(skipped.reason, skipped.id).toBe(skipped.id === 'media.eme' ? 'consent' : 'unsupported');
  }
  expect(report.skipped.map((s) => s.id)).toContain('media.eme');

  const video = report.results.find((r) => r.id === 'media.video-codecs')?.raw as {
    canPlayType: Record<string, string>;
    decodingInfo: unknown[] | null;
  };
  expect(Object.keys(video.canPlayType).length).toBeGreaterThan(20);
  expect(video.decodingInfo === null).toBe(!apis.mediaCapabilities);

  const sdp = report.results.find((r) => r.id === 'media.sdp')?.raw as
    | { offers: Array<{ name: string; sdp: string | null; error: unknown }> }
    | undefined;
  expect(sdp === undefined).toBe(!apis.RTCPeerConnection);
  if (sdp) {
    expect(sdp.offers.map((offer) => offer.name)).toEqual([
      'datachannel-av',
      'transceivers-recvonly',
    ]);
    for (const offer of sdp.offers) {
      expect(offer.error, offer.name).toBeNull();
      // Both offers ask for audio, video and a data channel; neither is applied.
      expect(offer.sdp).toContain('m=audio');
      expect(offer.sdp).toContain('m=video');
      expect(offer.sdp).toContain('m=application');
      expect(offer.sdp).not.toContain('a=candidate');
    }
    // No candidate pool and no applied offer: nothing is gathered, so no host port is bound and
    // no mDNS name is announced (review sdk-media-3).
    const peers = await page.evaluate(
      () =>
        (window as unknown as { __peers: Array<{ pool: number | null; applied: boolean }> })
          .__peers,
    );
    expect(peers.length).toBeGreaterThanOrEqual(2);
    for (const peer of peers) {
      expect(peer.pool ?? 0).toBe(0);
      expect(peer.applied).toBe(false);
    }
  }
});

test('media.eme runs at T3 only once the encrypted-media consent is granted', async ({
  page,
}, testInfo) => {
  const withoutGrant = await runInPage(page, ['media.eme'], 'T3');
  expect(withoutGrant.skipped).toEqual([{ id: 'media.eme', reason: 'permission' }]);
  const report = await runInPage(page, ['media.eme'], 'T3', undefined, ['encrypted-media']);
  const skipped = report.skipped.find((s) => s.id === 'media.eme');
  if (skipped) {
    expect(skipped.reason).toBe('unsupported');
    return;
  }
  const [result] = report.results;
  expect(result?.err ?? null).toBeNull();
  const eme = result?.raw as {
    results: Array<{ keySystem: string; supported: boolean }>;
    commercialSkipped: boolean;
  };
  expect(eme.results[0]?.keySystem).toBe('org.w3.clearkey');
  expect(eme.commercialSkipped).toBe(testInfo.project.name === 'firefox');
});

test('the prompt guard sees EME requests: none at T1, those of media.eme at T3', async ({
  harness,
  page,
}) => {
  await harness.open();
  const hasEme = await page.evaluate(
    () => typeof navigator.requestMediaKeySystemAccess === 'function',
  );
  test.skip(!hasEme, 'this engine build has no EME');
  // A T1 run of every registered collector never asks for a key system (it can prompt).
  await harness.run({ consentTier: 'T1' });
  expect(await harness.promptCalls()).toEqual([]);
  // The guard does record the request where it belongs, after the T3 consent.
  const t3 = await harness.run({
    ids: ['media.eme'],
    consentTier: 'T3',
    grantedPermissions: ['encrypted-media'],
  });
  expect(t3.results.map((r) => r.id)).toEqual(['media.eme']);
  const apis = new Set((await harness.promptCalls()).map((call) => call.api));
  expect([...apis]).toEqual(['Navigator.prototype.requestMediaKeySystemAccess']);
});

test('codec probes also run in a worker', async ({ page }) => {
  const report = await runInWorker(page, ['media.video-codecs', 'media.webcodecs']);
  const video = report.results.find((r) => r.id === 'media.video-codecs');
  expect(video?.err ?? null).toBeNull();
  expect((video?.raw as { canPlayType: unknown } | undefined)?.canPlayType).toBeNull();
  for (const skipped of report.skipped) expect(skipped.reason, skipped.id).toBe('unsupported');
});
