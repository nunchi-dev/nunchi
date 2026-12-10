/**
 * Canvas and WebGL readback detectors.
 *
 * A readback counts when it returns pixels from a canvas (or region) of at least 16×16 in a
 * lossless format, following the test-canvas criteria of Luo et al., "Canvassing the
 * Fingerprinters" (IMC 2025). Lossy exports and tiny reads (colour pickers, WebP support checks)
 * are counted as ignored. Confidence rises when the canvas holds text and is not attached to the
 * page, which is what fingerprinting canvases look like; visible canvases with exports are often
 * legitimate (charts, editors).
 */

import type { CompleteFinding, Confidence } from '../findings.ts';
import { bool, num, str, uniqueSorted } from '../util.ts';
import { type DetectContext, docScoped, eventsOf, type Indexed, makeFinding } from './common.ts';

const LOSSY = new Set(['image/jpeg', 'image/jpg', 'image/webp']);
const WEBGL_CONTEXTS = new Set(['webgl', 'webgl2', 'experimental-webgl']);

interface Readback {
  item: Indexed;
  canvas: string;
  method: string;
  width: number;
  height: number;
  text: boolean;
  detached: boolean;
}

export function detectCanvasReadback(ctx: DetectContext): CompleteFinding[] {
  const readbacks = eventsOf(ctx, 'canvas.readback');
  const canvas = readbacks.filter((r) => !isWebgl(r));
  const webgl = readbacks.filter((r) => isWebgl(r));
  return [
    summarize('canvas.readback', canvas, ctx.options.minCanvasSize, false),
    summarize('webgl.readback', webgl, ctx.options.minCanvasSize, true),
  ].filter((f): f is CompleteFinding => f !== undefined);
}

function isWebgl(item: Indexed): boolean {
  return WEBGL_CONTEXTS.has(str(item.event.data.context) ?? '');
}

function summarize(
  id: 'canvas.readback' | 'webgl.readback',
  items: readonly Indexed[],
  minSize: number,
  webgl: boolean,
): CompleteFinding | undefined {
  const kept: Readback[] = [];
  let ignored = 0;
  for (const item of items) {
    const readback = parse(item);
    if (!readback || readback.width < minSize || readback.height < minSize || isLossy(item)) {
      ignored += 1;
      continue;
    }
    kept.push(readback);
  }
  if (kept.length === 0) return undefined;
  const textDrawn = kept.some((r) => r.text);
  const detached = kept.some((r) => r.detached);
  const strong = kept.some((r) => r.text && r.detached);
  const confidence: Confidence = webgl
    ? detached
      ? 'high'
      : 'medium'
    : strong
      ? 'high'
      : textDrawn || detached
        ? 'medium'
        : 'low';
  const largest = kept.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
  return makeFinding(
    id,
    confidence,
    {
      readbacks: kept.length,
      methods: uniqueSorted(kept.map((r) => r.method)),
      canvases: new Set(kept.map((r) => r.canvas)).size,
      largest: `${largest.width}×${largest.height}`,
      ...(webgl ? {} : { textDrawn }),
      detached,
      ignored,
    },
    kept.map((r) => r.item),
  );
}

function parse(item: Indexed): Readback | undefined {
  const data = item.event.data;
  const canvas = docScoped(item.event, data.canvas);
  const width = num(data.regionWidth) ?? num(data.width);
  const height = num(data.regionHeight) ?? num(data.height);
  if (!canvas || width === undefined || height === undefined) return undefined;
  return {
    item,
    canvas,
    method: str(data.method) ?? 'unknown',
    width: Math.abs(width),
    height: Math.abs(height),
    text: bool(data.text) ?? false,
    detached: bool(data.connected) === false || bool(data.offscreen) === true,
  };
}

function isLossy(item: Indexed): boolean {
  const mime = str(item.event.data.mime);
  return mime !== undefined && LOSSY.has(mime.toLowerCase());
}
