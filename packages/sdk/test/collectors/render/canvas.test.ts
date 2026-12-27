import { describe, expect, it } from 'vitest';
import { CANVAS_PARAMS, canvas2dCollector } from '../../../src/collectors/render/canvas.js';
import {
  CANVAS_SCENES,
  KNOWN_ANSWER,
  knownAnswerDeviation,
  knownAnswerPixel,
} from '../../../src/collectors/render/canvasScenes.js';
import { textMetricsCollector } from '../../../src/collectors/render/textMetrics.js';
import { testContext } from '../_shared/context.js';
import { fakeDocument } from './fake-canvas.js';

function expectedPattern(): Uint8Array {
  const { width, height } = KNOWN_ANSWER;
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) out.set(knownAnswerPixel(x, y), (y * width + x) * 4);
  }
  return out;
}

describe('known-answer canvas pattern', () => {
  it('uses at least two colours, because Firefox skips single-colour canvases', () => {
    const colours = new Set(KNOWN_ANSWER.rects.map((rect) => rect.color.join()));
    colours.add(KNOWN_ANSWER.background.join());
    expect(colours.size).toBeGreaterThanOrEqual(2);
  });

  it('counts differing pixels, not differing channels', () => {
    const pixels = expectedPattern();
    expect(knownAnswerDeviation(pixels)).toBe(0);
    pixels[0] = (pixels[0] ?? 0) ^ 1;
    pixels[1] = (pixels[1] ?? 0) ^ 1;
    expect(knownAnswerDeviation(pixels)).toBe(1);
    pixels[4 * 500] = (pixels[4 * 500] ?? 0) ^ 1;
    expect(knownAnswerDeviation(pixels)).toBe(2);
  });
});

describe('render.canvas2d (R1)', () => {
  it('lists the library procedures first, then W2 scenes, as registry params.variants', () => {
    expect(CANVAS_SCENES.map((scene) => scene.name)).toEqual([
      'emoji',
      'hangul-cjk',
      'complex-scripts',
      'gradients-blend',
      'known-answer',
    ]);
    expect(CANVAS_PARAMS.variants).toEqual([
      'fpjs-text',
      'fpjs-geometry',
      'thumbmark',
      'clientjs',
      ...CANVAS_SCENES.map((scene) => scene.name),
    ]);
    expect(canvas2dCollector.version).toBe(3);
    expect(canvas2dCollector.params).toBe(CANVAS_PARAMS);
  });

  it('runs FingerprintJS on one canvas, ThumbmarkJS three times and ClientJS once', async () => {
    const { document, canvases } = fakeDocument();
    const ctx = testContext({ document });
    const raw = await canvas2dCollector.collect(ctx);
    expect(raw.variants.map((variant) => variant.name)).toEqual([
      'fpjs-text',
      'fpjs-geometry',
      'thumbmark',
      'thumbmark',
      'thumbmark',
      'clientjs',
      ...CANVAS_SCENES.map((scene) => scene.name),
    ]);
    const [text, geometry, ...rest] = raw.variants;
    expect(text).toEqual({
      name: 'fpjs-text',
      width: 240,
      height: 60,
      pngSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      winding: true,
      reencodeStable: true,
      error: null,
    });
    expect(geometry).toMatchObject({
      name: 'fpjs-geometry',
      width: 122,
      height: 110,
      winding: true,
    });
    // The FingerprintJS images share one canvas, resized from 1×1 as in the original.
    expect(canvases[0]?.calls.slice(0, 4)).toEqual([
      'size(1x1)',
      'rect(4)',
      'rect(4)',
      'size(240x60)',
    ]);
    expect(canvases[0]?.calls).toContain('size(122x110)');
    const thumbmark = rest.slice(0, 3);
    expect(thumbmark.map((variant) => (variant as { run: number }).run)).toEqual([0, 1, 2]);
    for (const variant of thumbmark) {
      expect(variant).toMatchObject({ width: 280, height: 20, error: null });
      expect(variant).not.toHaveProperty('pngSha256');
    }
    expect(rest[3]).toMatchObject({ name: 'clientjs', width: 300, height: 150, error: null });
  });

  it('records PNG and RGBA addresses per W2 scene and the known-answer result', async () => {
    const { document } = fakeDocument();
    const ctx = testContext({ document });
    const raw = await canvas2dCollector.collect(ctx);
    expect(raw.knownAnswerDeviation).toBe(0);
    // No cross-site frame (review sdk-render-6): an iframe shares the top-level site's noise seed,
    // so the record keeps the canvas evidence only, and the fake document would throw on an iframe.
    expect(Object.keys(raw)).toEqual(['variants', 'knownAnswerDeviation', 'pngCore']);
    // One core per variant that names a PNG, in the variants' order; the fake canvas's bytes are
    // not a PNG, so its chunks are not read.
    const pngs = raw.variants.filter((variant) => 'pngSha256' in variant && variant.pngSha256);
    expect(raw.pngCore).toEqual(
      pngs.map((variant) => ({ name: variant.name, sha256: null, extraChunks: null })),
    );
    // fpjs-text, fpjs-geometry and clientjs as PNG; three ThumbmarkJS runs as RGBA; PNG and RGBA
    // per W2 scene: at most 16 distinct blobs per run.
    expect(ctx.sunk).toHaveLength(3 + 3 + CANVAS_SCENES.length * 2);
    expect(ctx.sunk.length).toBeLessThanOrEqual(16);
    const known = raw.variants.find((variant) => variant.name === 'known-answer') as {
      rgbaSha256: string;
    };
    const rgba = ctx.sunk.find((blob) => blob.sha256 === known.rgbaSha256);
    expect(rgba?.mediaType).toBe('application/vnd.nunchi.rgba8');
    expect(rgba?.bytes).toBe(KNOWN_ANSWER.width * KNOWN_ANSWER.height * 4);
  });

  it('records an unstable text encoding instead of dropping the images', async () => {
    const { document } = fakeDocument([], { noisyEncoding: true });
    const raw = await canvas2dCollector.collect(testContext({ document }));
    expect(raw.variants[0]).toMatchObject({ name: 'fpjs-text', reencodeStable: false });
    expect(raw.variants[1]).toMatchObject({ name: 'fpjs-geometry', error: null });
  });

  it('runs in workers through OffscreenCanvas', () => {
    expect(canvas2dCollector.contexts).toEqual(['window', 'worker']);
    expect(canvas2dCollector.repeat).toBe(2);
  });
});

describe('render.text-metrics (R2)', () => {
  it('records the font the engine actually applied, so rejected font strings are visible', async () => {
    const { document } = fakeDocument(['math']);
    const raw = await textMetricsCollector.collect(testContext({ document }));
    const math = raw.fonts.indexOf('16px math');
    expect(raw.appliedFonts[math]).toBe('10px sans-serif');
    expect(raw.appliedFonts[0]).toBe('16px serif');
    expect(raw.values).toHaveLength(raw.fonts.length);
    expect(raw.values[0]?.[0]).toHaveLength(raw.fields.length);
    expect(raw.values[0]?.[0]?.[raw.fields.indexOf('emHeightAscent')]).toBeNull();
    expect(textMetricsCollector.params).toMatchObject({ resetFont: '10px sans-serif' });
  });
});
