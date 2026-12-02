import { expect, test } from '@playwright/test';
import { availableApis, FIXTURE, runInPage, runInWorker } from '../../fixtures/w2/harness.js';

test.beforeEach(async ({ page }) => {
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
  for (const skipped of report.skipped) expect(skipped.reason, skipped.id).toBe('unsupported');

  const video = report.results.find((r) => r.id === 'media.video-codecs')?.raw as {
    canPlayType: Record<string, string>;
    decodingInfo: unknown[] | null;
  };
  expect(Object.keys(video.canPlayType).length).toBeGreaterThan(20);
  expect(video.decodingInfo === null).toBe(!apis.mediaCapabilities);

  const sdp = report.results.find((r) => r.id === 'media.sdp')?.raw as { sdp: string } | undefined;
  expect(sdp === undefined).toBe(!apis.RTCPeerConnection);
  if (sdp) {
    expect(sdp.sdp).toContain('m=audio');
    expect(sdp.sdp).toContain('m=video');
    expect(sdp.sdp).not.toContain('a=candidate');
  }

  const eme = report.results.find((r) => r.id === 'media.eme')?.raw as
    | { results: Array<{ keySystem: string; supported: boolean }>; commercialSkipped: boolean }
    | undefined;
  if (eme) {
    expect(eme.results[0]?.keySystem).toBe('org.w3.clearkey');
    expect(eme.commercialSkipped).toBe(testInfo.project.name === 'firefox');
  }
});

test('codec probes also run in a worker', async ({ page }) => {
  const report = await runInWorker(page, ['media.video-codecs', 'media.webcodecs']);
  const video = report.results.find((r) => r.id === 'media.video-codecs');
  expect(video?.err ?? null).toBeNull();
  expect((video?.raw as { canPlayType: unknown } | undefined)?.canPlayType).toBeNull();
  for (const skipped of report.skipped) expect(skipped.reason, skipped.id).toBe('unsupported');
});
