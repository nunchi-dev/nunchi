import { expect, type Page, test } from '@playwright/test';
import {
  availableApis,
  blobFor,
  collectDirect,
  FIXTURE,
  runInPage,
  verifyBlob,
} from '../../fixtures/w2/harness.js';

/** Skips Web Audio tests on engine builds without it (Playwright's Windows WebKit). */
async function requireOfflineAudio(page: Page): Promise<void> {
  const apis = await availableApis(page);
  if (!apis.OfflineAudioContext) {
    const report = await runInPage(page, ['audio.offline.compressor']);
    expect(report.skipped).toEqual([{ id: 'audio.offline.compressor', reason: 'unsupported' }]);
  }
  test.skip(!apis.OfflineAudioContext, 'this engine build has no Web Audio');
}

interface ChannelRaw {
  readonly pcmSha256: string;
  readonly uniqueSamples: number;
}
interface VariantRaw {
  readonly name: string;
  readonly error: { readonly name: string } | null;
  readonly length: number | null;
  readonly channels: readonly ChannelRaw[];
  readonly extra: { readonly frequencySha256: string; readonly timeDomainSha256: string } | null;
}
interface ThumbmarkRaw {
  readonly name: 'thumbmark';
  readonly error: { readonly name: string } | null;
  readonly length: number | null;
  readonly sumAbs: number;
  readonly pcmSha256: string;
  readonly destinationMaxChannelCount: number;
  readonly bufferSourceChannelCountMode: string;
}

/** `sumAbs += Math.abs(sample)` over [from, to) of a float32 little-endian PCM blob. */
function sumAbsOf(pcm: Uint8Array<ArrayBuffer>, from: number, to: number): number {
  const view = new DataView(pcm.buffer);
  let sumAbs = 0;
  for (let i = from; i < to; i++) sumAbs += Math.abs(view.getFloat32(i * 4, true));
  return sumAbs;
}

test.beforeEach(async ({ page }) => {
  await page.goto(FIXTURE);
});

test('audio.offline.compressor: the raw sum is recomputable from the PCM blob', async ({
  page,
}) => {
  await requireOfflineAudio(page);
  const [result] = await collectDirect<{
    sumAbs: number;
    sampleRate: number;
    length: number;
    pcmSha256: string;
  }>(page, ['audio.offline.compressor']);
  expect(result?.error).toBeNull();
  expect(result?.raw).toMatchObject({ sampleRate: 44100, length: 5000 });
  expect(result?.blobs).toHaveLength(1);
  const blob = result?.blobs[0];
  expect(blob?.mediaType).toBe('application/vnd.nunchi.pcm-f32le');
  expect(result?.raw.pcmSha256).toBe(blob?.sha256);
  const pcm = await verifyBlob(blob as NonNullable<typeof blob>);
  expect(pcm.byteLength).toBe(5000 * 4);
  expect(sumAbsOf(pcm, 4500, 5000)).toBe(result?.raw.sumAbs);
});

test('audio.offline.variants: every variant renders or reports its own error', async ({ page }) => {
  await requireOfflineAudio(page);
  const [result] = await collectDirect<{
    variants: Array<VariantRaw | ThumbmarkRaw>;
    nodeDefaults: unknown;
  }>(page, ['audio.offline.variants']);
  expect(result?.error).toBeNull();
  const all = result?.raw.variants ?? [];
  expect(all.map((v) => v.name)).toEqual([
    'osc-sawtooth',
    'osc-square',
    'osc-custom',
    'biquad-lowpass',
    'biquad-peaking',
    'waveshaper-4x',
    'convolver',
    'panner-hrtf',
    'iir',
    'param-automation',
    'compressor-analyser',
    'thumbmark',
  ]);
  expect(result?.raw.nodeDefaults).not.toBeNull();

  // ThumbmarkJS createAudioFingerprint: the sum covers every sample of the PCM blob.
  const thumbmark = all.find((v): v is ThumbmarkRaw => v.name === 'thumbmark');
  expect(thumbmark?.error).toBeNull();
  const thumbmarkPcm = await verifyBlob(blobFor(result as never, thumbmark?.pcmSha256));
  expect(thumbmarkPcm.byteLength).toBe(5000 * 4);
  expect(sumAbsOf(thumbmarkPcm, 0, 5000)).toBe(thumbmark?.sumAbs);
  expect(thumbmark?.destinationMaxChannelCount).toBe(1);
  expect(thumbmark?.bufferSourceChannelCountMode).toBe('max');

  const variants = all.filter((v): v is VariantRaw => v.name !== 'thumbmark');
  for (const variant of variants) {
    if (variant.error) continue;
    expect(variant.channels.length, variant.name).toBe(variant.name === 'panner-hrtf' ? 2 : 1);
    for (const channel of variant.channels) {
      const pcm = await verifyBlob(blobFor(result as never, channel.pcmSha256));
      expect(pcm.byteLength).toBe((variant.length ?? 0) * 4);
    }
  }
  const analyser = variants.find((v) => v.name === 'compressor-analyser');
  if (analyser?.extra) {
    const frequency = await verifyBlob(blobFor(result as never, analyser.extra.frequencySha256));
    expect(frequency.byteLength).toBe(1024 * 4);
  }
  expect(variants.filter((v) => v.error === null).length).toBeGreaterThanOrEqual(10);
});

test('audio.decode: reference clips decode at their native rate (research data)', async ({
  page,
}, testInfo) => {
  await requireOfflineAudio(page);
  const [result] = await collectDirect<{
    clips: Array<{ name: string; error: { name: string } | null; sampleRate: number | null }>;
  }>(page, ['audio.decode']);
  expect(result?.error).toBeNull();
  const clips = result?.raw.clips ?? [];
  testInfo.annotations.push({
    type: 'decoded',
    description: clips.map((c) => `${c.name}:${c.error ? c.error.name : c.sampleRate}`).join(' '),
  });
  expect(clips.find((c) => c.name === 'wav')?.error).toBeNull();
  for (const blob of result?.blobs ?? []) await verifyBlob(blob);
});

test('audio.live.props, speech voices and codecs run without throwing', async ({ page }) => {
  const report = await runInPage(page, ['audio.live.props', 'audio.speech-voices', 'audio.codecs']);
  for (const result of report.results) expect(result.err, result.id).toBeNull();
  for (const skipped of report.skipped) expect(skipped.reason, skipped.id).toBe('unsupported');
  const live = report.results.find((r) => r.id === 'audio.live.props');
  if (live) {
    expect(['suspended', 'running']).toContain((live.raw as { initialState: string }).initialState);
  }
  const voices = report.results.find((r) => r.id === 'audio.speech-voices')?.raw as
    | { voicesChangedFired: boolean; waitedMs: number }
    | undefined;
  if (voices) {
    expect(typeof voices.voicesChangedFired).toBe('boolean');
    expect(voices.waitedMs).toBeGreaterThanOrEqual(0);
    expect(voices.waitedMs).toBeLessThan(2000);
  }
  const codecs = report.results.find((r) => r.id === 'audio.codecs')?.raw as {
    canPlayType: Record<string, string> | null;
  };
  expect(codecs.canPlayType).not.toBeNull();
});
