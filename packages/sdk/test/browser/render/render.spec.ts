import { expect, test } from '../harness.js';
import {
  availableApis,
  blobFor,
  collectDirect,
  FIXTURE,
  runInPage,
  runInWorker,
  verifyBlob,
} from '../w2.js';

interface CanvasVariant {
  readonly name: string;
  readonly run?: number;
  readonly width: number;
  readonly height: number;
  readonly pngSha256?: string | null;
  readonly rgbaSha256?: string | null;
  readonly winding?: boolean | null;
  readonly reencodeStable?: boolean | null;
  readonly error: unknown;
}
interface CanvasRaw {
  readonly variants: readonly CanvasVariant[];
  readonly knownAnswerDeviation: number | null;
}

type SpanSize = [number, number];
interface OffsetSet {
  readonly baseline: Record<string, SpanSize>;
  readonly fonts: Record<string, SpanSize[]>;
}
interface FontsRaw {
  readonly probeSets: {
    readonly nunchi: OffsetSet;
    readonly 'fpjs-52': OffsetSet;
    readonly 'thumbmark-90': { fonts: Record<string, unknown> } | null;
    readonly clientjs: OffsetSet;
  };
  readonly preferences: {
    readonly fpjs: { widths: Record<string, unknown>; devicePixelRatio: unknown };
  };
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
  // No in-page cross-site test (review sdk-render-6): the record holds the canvas evidence only.
  expect(Object.keys(raw)).toEqual(['variants', 'knownAnswerDeviation', 'pngCore']);
  // FingerprintJS's winding test and its double encoding of the text image.
  expect(raw.variants.find((v) => v.name === 'fpjs-text')).toMatchObject({
    winding: true,
    reencodeStable: true,
  });
  expect(raw.variants.find((v) => v.name === 'fpjs-geometry')?.winding).toBe(true);
  // ThumbmarkJS renders three times; without noise every run is identical.
  const thumbmark = raw.variants.filter((v) => v.name === 'thumbmark');
  expect(thumbmark.map((v) => v.run)).toEqual([0, 1, 2]);
  expect(new Set(thumbmark.map((v) => v.rgbaSha256)).size).toBe(1);
  // At most 16 distinct blobs per run keep blobRefs within the payload limit of 32.
  const refs = new Set(raw.variants.flatMap((v) => [v.pngSha256, v.rgbaSha256]).filter(Boolean));
  expect(refs.size).toBeLessThanOrEqual(16);
});

test('render.canvas2d: blobs match the evidence formats and no frame is created', async ({
  page,
}) => {
  const [result] = await collectDirect<CanvasRaw>(page, ['render.canvas2d']);
  expect(result?.error).toBeNull();
  const raw = result?.raw as CanvasRaw;
  for (const variant of raw.variants) {
    expect(variant.error, variant.name).toBeNull();
    if (variant.pngSha256 !== undefined) {
      await verifyBlob(blobFor(result as never, variant.pngSha256));
    }
    if (variant.rgbaSha256 !== undefined) {
      const rgba = await verifyBlob(blobFor(result as never, variant.rgbaSha256));
      expect(rgba.byteLength).toBe(variant.width * variant.height * 4);
    }
  }
  expect(raw.variants.find((v) => v.name === 'clientjs')).toMatchObject({
    width: 300,
    height: 150,
  });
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
  const fonts = report.results.find((r) => r.id === 'render.fonts')?.raw as FontsRaw;
  const bases = ['monospace', 'sans-serif', 'serif'];
  /** Families whose spans differ from the base sizes: FingerprintJS's availability rule. */
  const detected = (set: OffsetSet) =>
    Object.values(set.fonts).filter((sizes) =>
      sizes.some(([w, h], i) => {
        const [bw, bh] = set.baseline[bases[i] as string] ?? [];
        return w !== bw || h !== bh;
      }),
    );
  for (const name of ['nunchi', 'fpjs-52', 'clientjs'] as const) {
    const set = fonts.probeSets[name];
    expect(Object.keys(set.baseline), name).toEqual(bases);
    for (const sizes of Object.values(set.fonts)) expect(sizes, name).toHaveLength(3);
  }
  // W2's list covers Windows, macOS and Linux fonts; the library lists may find nothing on a
  // minimal Linux image.
  expect(detected(fonts.probeSets.nunchi).length).toBeGreaterThan(0);
  // The library sets hold every family of their library, in its order, on every engine (W9's
  // adapters index them by name; review sdk-render-1).
  expect(Object.keys(fonts.probeSets['fpjs-52'].fonts)).toHaveLength(52);
  expect(Object.keys(fonts.probeSets['fpjs-52'].fonts)).toContain('Gill Sans');
  expect(Object.keys(fonts.probeSets.clientjs.fonts)).toHaveLength(231);
  for (const set of [fonts.probeSets['fpjs-52'], fonts.probeSets.clientjs]) {
    expect(Object.keys(set)).toEqual(['method', 'baseline', 'fonts']);
  }
  const thumbmark = fonts.probeSets['thumbmark-90'];
  expect(thumbmark).not.toBeNull();
  expect(Object.keys(thumbmark?.fonts ?? {})).toHaveLength(89);
  for (const width of Object.values(thumbmark?.fonts ?? {})) expect(typeof width).toBe('number');
  expect(Object.keys(fonts.preferences.fpjs.widths)).toEqual([
    'default',
    'apple',
    'serif',
    'sans',
    'mono',
    'min',
    'system',
  ]);
  expect(typeof fonts.preferences.fpjs.devicePixelRatio).toBe('number');
  const rects = report.results.find((r) => r.id === 'render.domrect-svg')?.raw as {
    inlineClientRects: unknown[];
    emoji: unknown[];
  };
  expect(rects.inlineClientRects.length).toBeGreaterThan(1);
  expect(rects.emoji).toHaveLength(10);
});

test('DOMRect measures the same under a Content Security Policy without inline styles', async ({
  page,
}) => {
  const read = async () => {
    const report = await runInPage(page, ['render.domrect-svg']);
    expect(report.results[0]?.err).toBeNull();
    return report.results[0]?.raw;
  };
  const free = await read();
  const refused: string[] = [];
  page.on('console', (message) => {
    if (/content.security.policy|refused to apply/i.test(message.text()))
      refused.push(message.text());
  });
  // The policy of @nunchi/demo and of many other pages: styles come from stylesheets only.
  await page.route('**/*.html', async (route) => {
    const response = await route.fetch();
    const policy = '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">';
    const body = (await response.text()).replace('<head>', `<head>${policy}`);
    await route.fulfill({ response, body });
  });
  await page.goto(FIXTURE);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<i id="styled" style="display: none"></i>');
  });
  // The policy is in force: it dropped that style.
  expect(await page.locator('#styled').evaluate((node) => getComputedStyle(node).display)).toBe(
    'inline',
  );
  refused.length = 0;
  expect(await read()).toEqual(free);
  expect(refused).toEqual([]);
});

test('DOM-measuring collectors never widen the page while they measure', async ({ page }) => {
  // Samples the page's horizontal overflow on every frame while render.fonts, render.domrect-svg
  // and render.mathml run (review sdk-render-3): their 4000px measuring area stays in the page
  // across the font probe's yields and must never add to the scrollable overflow.
  await page.evaluate(() => {
    const scope = window as unknown as { __overflow: number[]; __sampling: boolean };
    scope.__overflow = [];
    scope.__sampling = true;
    const sample = () => {
      const root = document.documentElement;
      scope.__overflow.push(root.scrollWidth - root.clientWidth);
      if (scope.__sampling) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  const report = await runInPage(page, ['render.fonts', 'render.domrect-svg', 'render.mathml']);
  for (const result of report.results) expect(result.err, result.id).toBeNull();
  const samples = await page.evaluate(() => {
    const scope = window as unknown as { __overflow: number[]; __sampling: boolean };
    scope.__sampling = false;
    return scope.__overflow;
  });
  expect(samples.length, 'frames sampled during the run').toBeGreaterThan(2);
  expect(Math.max(...samples), 'horizontal overflow in any frame').toBeLessThanOrEqual(0);
});

test('render.webgl-params and render.webgl-image read WebGL and release it', async ({ page }) => {
  const [params, image] = await collectDirect<{
    contextType: string | null;
    version?: unknown;
    parameters?: Record<string, unknown>;
    constants?: Array<[string, number]>;
    extensionConstants?: Record<string, unknown>;
    shaderPrecisions?: Record<string, unknown>;
    error: unknown;
    majorPerformanceCaveat: boolean | null;
  }>(page, ['render.webgl-params', 'render.webgl-image']);
  expect(params?.error).toBeNull();
  if (params?.raw.contextType === null) {
    // No context could be created (for example headless Firefox on Linux without GL): recorded as
    // a null context type and as the error of every image variant, never as a failed signal
    // (no-webgl.spec.ts runs this case on every OS).
    expect(params.raw.majorPerformanceCaveat).toBeNull();
    expect(image?.error).toBeNull();
    expect((image?.raw as { contextType?: unknown } | undefined)?.contextType).toBeNull();
    const unavailable =
      (image?.raw as { variants?: Array<{ error: { message: string } | null }> } | undefined)
        ?.variants ?? [];
    expect(unavailable.map((variant) => variant.error?.message)).toEqual(
      Array.from({ length: 4 }, () => 'WebGL is not available'),
    );
    test.skip(true, 'this environment cannot create WebGL contexts');
  }
  const gl = params?.raw;
  expect(gl?.contextType).toBe('webgl');
  expect(gl?.error).toBeNull();
  expect(gl?.version).toMatch(/WebGL/);
  // MAX_TEXTURE_SIZE (3379) is one of FingerprintJS's 80 parameter codes.
  expect(gl?.constants).toContainEqual(['MAX_TEXTURE_SIZE', 3379]);
  expect(typeof gl?.parameters?.['3379']).toBe('number');
  expect(Object.keys(gl?.shaderPrecisions ?? {})).toHaveLength(12);

  expect(image?.error).toBeNull();
  // The marker readers test for a browser without WebGL: here a context exists.
  expect((image?.raw as { contextType?: unknown } | undefined)?.contextType).toBe('webgl');
  interface ImageVariant {
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly rgbaSha256: string;
    readonly rowOrder: string;
    readonly error: unknown;
  }
  const variants = (image?.raw as { variants?: ImageVariant[] } | undefined)?.variants ?? [];
  expect(variants.map((v) => v.name)).toEqual([
    'blend-triangles',
    'thumbmark',
    'thumbmark',
    'thumbmark',
  ]);
  for (const variant of variants) {
    expect(variant.error, variant.name).toBeNull();
    expect(variant.rowOrder).toBe('bottom-up');
    const rgba = await verifyBlob(blobFor(image as never, variant.rgbaSha256));
    expect(rgba.byteLength).toBe(variant.width * variant.height * 4);
  }
  // ThumbmarkJS's three runs share one context; without noise they are identical.
  expect(new Set(variants.slice(1).map((v) => v.rgbaSha256)).size).toBe(1);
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
