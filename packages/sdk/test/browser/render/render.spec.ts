import { expect, test } from '@playwright/test';
import {
  availableApis,
  blobFor,
  CANVAS_PROBE,
  collectDirect,
  FIXTURE,
  runInPage,
  runInWorker,
  verifyBlob,
} from '../../fixtures/w2/harness.js';

interface CanvasVariant {
  readonly name: string;
  readonly width?: number;
  readonly height?: number;
  readonly pngSha256?: string | null;
  readonly rgbaSha256?: string | null;
  readonly winding?: boolean | null;
  readonly error: unknown;
}
interface CanvasRaw {
  readonly variants: readonly CanvasVariant[];
  readonly knownAnswerDeviation: number | null;
  readonly crossSiteDiffers: boolean | null;
  readonly crossSiteVariants: readonly unknown[] | null;
}

test.beforeEach(async ({ page }) => {
  await page.goto(FIXTURE);
});

test('render.canvas2d: two runs agree and the known-answer scene is exact', async ({ page }) => {
  const report = await runInPage(page, ['render.canvas2d']);
  const [result] = report.results;
  expect(result?.err).toBeNull();
  expect(result?.runs).toBe(2);
  // Playwright's stock engines inject no canvas noise.
  expect(result?.stableAcrossRuns).toBe(true);
  const raw = result?.raw as CanvasRaw;
  expect(raw.knownAnswerDeviation).toBe(0);
  expect(raw.crossSiteDiffers).toBeNull();
  expect(raw.variants.find((v) => v.name === 'winding')?.winding).toBe(true);
});

test('render.canvas2d: blobs match the evidence formats and the cross-site probe agrees', async ({
  page,
}) => {
  const [result] = await collectDirect<CanvasRaw>(page, ['render.canvas2d'], {
    canvasProbeUrl: CANVAS_PROBE,
  });
  expect(result?.error).toBeNull();
  const raw = result?.raw as CanvasRaw;
  for (const variant of raw.variants) {
    if (variant.name === 'winding') continue;
    expect(variant.error, variant.name).toBeNull();
    await verifyBlob(blobFor(result as never, variant.pngSha256));
    const rgba = await verifyBlob(blobFor(result as never, variant.rgbaSha256));
    expect(rgba.byteLength).toBe((variant.width ?? 0) * (variant.height ?? 0) * 4);
  }
  // localhost and 127.0.0.1 are different sites; stock engines seed no per-site noise.
  expect(raw.crossSiteVariants).toHaveLength(7);
  expect(raw.crossSiteDiffers).toBe(false);
  expect(await page.locator('iframe').count()).toBe(0);
});

test('text metrics, DOMRect/SVG, fonts and MathML produce finite measurements', async ({
  page,
}) => {
  const report = await runInPage(page, [
    'render.text-metrics',
    'render.domrect-svg',
    'render.fonts',
    'render.mathml',
  ]);
  for (const result of report.results) expect(result.err, result.id).toBeNull();
  const fonts = report.results.find((r) => r.id === 'render.fonts')?.raw as {
    base: number[][];
    families: string[];
    sizes: number[][];
  };
  expect(fonts.sizes).toHaveLength(fonts.families.length);
  const detected = fonts.families.filter((_, index) =>
    (fonts.sizes[index] ?? []).some((value, i) => value !== fonts.base[i >> 1]?.[i & 1]),
  );
  expect(detected.length).toBeGreaterThan(0);
  const rects = report.results.find((r) => r.id === 'render.domrect-svg')?.raw as {
    inlineClientRects: unknown[];
    emoji: unknown[];
  };
  expect(rects.inlineClientRects.length).toBeGreaterThan(1);
  expect(rects.emoji).toHaveLength(10);
});

test('render.webgl-params and render.webgl-image read WebGL and release it', async ({ page }) => {
  const [params, image] = await collectDirect<{
    webgl: { parameters: Record<string, unknown>; extensions: string[] } | null;
    majorPerformanceCaveat: boolean | null;
  }>(page, ['render.webgl-params', 'render.webgl-image']);
  expect(params?.error).toBeNull();
  if (params?.raw.webgl === null) {
    // No context could be created (for example headless Firefox on Linux without GL): recorded as
    // null parameters and an image error, never as a crash.
    expect(params.raw.majorPerformanceCaveat).toBeNull();
    expect(image?.error?.message).toBe('WebGL is not available');
    test.skip(true, 'this environment cannot create WebGL contexts');
  }
  expect(params?.raw.webgl?.parameters.VERSION).toMatch(/WebGL/);
  expect(image?.error).toBeNull();
  const raw = image?.raw as unknown as { width: number; height: number; rgbaSha256: string };
  const rgba = await verifyBlob(blobFor(image as never, raw.rgbaSha256));
  expect(rgba.byteLength).toBe(raw.width * raw.height * 4);
});

test('render.webgpu reports adapters or is skipped as unsupported', async ({ page }) => {
  const report = await runInPage(page, ['render.webgpu']);
  const skipped = report.skipped.find((s) => s.id === 'render.webgpu');
  if (skipped) {
    expect(skipped.reason).toBe('unsupported');
    return;
  }
  const [result] = report.results;
  expect(result?.err).toBeNull();
  const raw = result?.raw as { adapters: unknown[]; powerPreferenceProbed: boolean };
  expect(raw.adapters).toHaveLength(raw.powerPreferenceProbed ? 3 : 1);
});

test('canvas, text metrics and WebGL also run in a worker (OffscreenCanvas)', async ({ page }) => {
  const apis = await availableApis(page);
  const report = await runInWorker(page, [
    'render.canvas2d',
    'render.text-metrics',
    'render.webgl-params',
  ]);
  for (const skipped of report.skipped) expect(skipped.reason, skipped.id).toBe('unsupported');
  if (!apis.OffscreenCanvas) {
    expect(report.skipped.map((s) => s.id)).toContain('render.canvas2d');
    test.skip(true, 'this engine build has no OffscreenCanvas');
  }
  const canvas = report.results.find((r) => r.id === 'render.canvas2d');
  expect(canvas?.err ?? null).toBeNull();
  expect(report.results.find((r) => r.id === 'render.text-metrics')?.err ?? null).toBeNull();
  expect((canvas?.raw as CanvasRaw | undefined)?.knownAnswerDeviation).toBe(0);
});
