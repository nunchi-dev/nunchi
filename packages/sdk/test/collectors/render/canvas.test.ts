import { describe, expect, it } from 'vitest';
import { canvas2dCollector } from '../../../src/collectors/render/canvas.js';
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
  it('keeps the FingerprintJS scenes first and the registry variant order', () => {
    expect(CANVAS_SCENES.map((scene) => scene.name)).toEqual([
      'fpjs-text',
      'fpjs-geometry',
      'emoji',
      'hangul-cjk',
      'complex-scripts',
      'gradients-blend',
      'known-answer',
    ]);
    expect(CANVAS_SCENES.slice(0, 2).map((s) => [s.width, s.height])).toEqual([
      [240, 60],
      [122, 110],
    ]);
  });

  it('records PNG and RGBA addresses per scene, the winding probe and the known-answer result', async () => {
    const { document } = fakeDocument();
    const ctx = testContext({ document });
    const raw = await canvas2dCollector.collect(ctx);
    expect(raw.variants.map((variant) => variant.name)).toEqual([
      ...CANVAS_SCENES.map((scene) => scene.name),
      'winding',
    ]);
    expect(raw.variants.at(-1)).toEqual({ name: 'winding', winding: true, error: null });
    expect(raw.knownAnswerDeviation).toBe(0);
    expect(raw.crossSiteDiffers).toBeNull();
    expect(ctx.sunk).toHaveLength(CANVAS_SCENES.length * 2);
    const known = raw.variants.find((variant) => variant.name === 'known-answer');
    const rgba = ctx.sunk.find(
      (blob) =>
        blob.mediaType === 'application/vnd.nunchi.rgba8' &&
        'rgbaSha256' in (known ?? {}) &&
        blob.sha256 === (known as { rgbaSha256: string }).rgbaSha256,
    );
    expect(rgba?.bytes).toBe(KNOWN_ANSWER.width * KNOWN_ANSWER.height * 4);
    expect(ctx.sunk.filter((blob) => blob.mediaType === 'image/png')).toHaveLength(
      CANVAS_SCENES.length,
    );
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
  });
});
