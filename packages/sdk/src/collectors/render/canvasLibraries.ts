import type { CollectContext, SignalError } from '../../core/types.js';
import { emitBlob, MEDIA_TYPE } from '../_shared/blob.js';
import type { PngCores } from '../_shared/pngCore.js';
import { errorOf } from '../_shared/util.js';
import { type Canvas2D, context2d, createCanvas, pngBytes, rgbaBytes } from './canvasSurface.js';

/**
 * Canvas procedures of the libraries W9's adapters recompute (docs/proposals/W9-contract.md §2),
 * mirrored step by step: FingerprintJS 5.3.0 `getUnstableCanvasFingerprint` (MIT, Copyright (c)
 * 2025 FingerprintJS, Inc), ThumbmarkJS 1.13.0 `generateCanvasImageData` (MIT, Copyright (c) 2024
 * Ilkka) and ClientJS 0.2.1 `getCanvasPrint` (Apache-2.0). The PNG bytes are stored losslessly, so
 * adapters rebuild the data URLs these libraries hash.
 */

/** 😃 written as a surrogate pair, as FingerprintJS does, so that bundlers cannot re-encode it. */
const SMILEY = String.fromCharCode(55357, 56835);

/** Default size of a new canvas element, which ClientJS and ThumbmarkJS start from. */
const DEFAULT_CANVAS = { width: 300, height: 150 } as const;

/** Runs of ThumbmarkJS's canvas component (registry `params.thumbmarkRuns`). */
export const THUMBMARK_CANVAS_RUNS = 3;

export interface FpjsTextVariant {
  readonly name: 'fpjs-text';
  readonly width: number;
  readonly height: number;
  readonly pngSha256: string | null;
  /** `isPointInPath(5, 5, 'evenodd')` result of the winding test, as FingerprintJS records it. */
  readonly winding: boolean | null;
  /** Both `toDataURL()` calls returned the same image (FingerprintJS marks the canvas unstable). */
  readonly reencodeStable: boolean | null;
  readonly error: SignalError | null;
}

export interface FpjsGeometryVariant {
  readonly name: 'fpjs-geometry';
  readonly width: number;
  readonly height: number;
  readonly pngSha256: string | null;
  readonly winding: boolean | null;
  readonly error: SignalError | null;
}

export interface ThumbmarkCanvasVariant {
  readonly name: 'thumbmark';
  /** 0-based run (ThumbmarkJS renders three times and keeps the most frequent image). */
  readonly run: number;
  readonly width: number;
  readonly height: number;
  readonly rgbaSha256: string | null;
  readonly error: SignalError | null;
}

export interface ClientjsCanvasVariant {
  readonly name: 'clientjs';
  readonly width: number;
  readonly height: number;
  readonly pngSha256: string | null;
  readonly error: SignalError | null;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

function drawFpjsText(context: Canvas2D): void {
  context.textBaseline = 'alphabetic';
  context.fillStyle = '#f60';
  context.fillRect(100, 1, 62, 20);
  context.fillStyle = '#069';
  // Times New Roman is not a default font on every system; FingerprintJS relies on that.
  context.font = '11pt "Times New Roman"';
  const printedText = `Cwm fjordbank gly ${SMILEY}`;
  context.fillText(printedText, 2, 15);
  context.fillStyle = 'rgba(102, 204, 0, 0.2)';
  context.font = '18pt Arial';
  context.fillText(printedText, 4, 45);
}

/** As in the original, the winding arcs extend the last circle's path (no `beginPath`). */
function drawFpjsGeometry(context: Canvas2D): void {
  context.globalCompositeOperation = 'multiply';
  for (const [color, x, y] of [
    ['#f2f', 40, 40],
    ['#2ff', 80, 40],
    ['#ff2', 60, 80],
  ] as const) {
    context.fillStyle = color;
    context.beginPath();
    context.arc(x, y, 40, 0, Math.PI * 2, true);
    context.closePath();
    context.fill();
  }
  context.fillStyle = '#f9c';
  context.arc(60, 60, 60, 0, Math.PI * 2, true);
  context.arc(60, 60, 20, 0, Math.PI * 2, true);
  context.fill('evenodd');
}

/**
 * FingerprintJS `getUnstableCanvasFingerprint` on one canvas, in its order: 1×1 canvas with the
 * winding test, the text image (240×60) encoded twice, then the geometry image (122×110) on the
 * same canvas. Unlike FingerprintJS, the geometry image is rendered even when the two text
 * encodings differ; `reencodeStable` records that case.
 */
export async function fpjsCanvas(
  ctx: CollectContext,
  cores?: PngCores,
): Promise<[FpjsTextVariant, FpjsGeometryVariant]> {
  let winding: boolean | null = null;
  let text: FpjsTextVariant = {
    name: 'fpjs-text',
    width: 240,
    height: 60,
    pngSha256: null,
    winding: null,
    reencodeStable: null,
    error: null,
  };
  const geometry = (pngSha256: string | null, error: SignalError | null): FpjsGeometryVariant => ({
    name: 'fpjs-geometry',
    width: 122,
    height: 110,
    pngSha256,
    winding,
    error,
  });
  const canvas = createCanvas(ctx.env.global, 1, 1);
  const context = canvas ? context2d(canvas) : null;
  if (!canvas || !context) {
    const error = errorOf(new Error('2d context is not available'));
    return [{ ...text, error }, geometry(null, error)];
  }
  try {
    context.rect(0, 0, 10, 10);
    context.rect(2, 2, 6, 6);
    winding = !context.isPointInPath(5, 5, 'evenodd');
    canvas.width = 240;
    canvas.height = 60;
    drawFpjsText(context);
    const first = await pngBytes(canvas);
    const second = await pngBytes(canvas);
    const png = await emitBlob(ctx, MEDIA_TYPE.png, first);
    await cores?.add(png.sha256, first);
    text = { ...text, pngSha256: png.sha256, winding, reencodeStable: equalBytes(first, second) };
  } catch (error) {
    const failed = errorOf(error);
    return [{ ...text, winding, error: failed }, geometry(null, failed)];
  }
  try {
    canvas.width = 122;
    canvas.height = 110;
    drawFpjsGeometry(context);
    const bytes = await pngBytes(canvas);
    const png = await emitBlob(ctx, MEDIA_TYPE.png, bytes);
    await cores?.add(png.sha256, bytes);
    return [text, geometry(png.sha256, null)];
  } catch (error) {
    return [text, geometry(null, errorOf(error))];
  }
}

/** ThumbmarkJS `generateCanvasImageData`: a fresh 280×20 canvas per run, read as RGBA. */
export async function thumbmarkCanvas(
  ctx: CollectContext,
  run: number,
): Promise<ThumbmarkCanvasVariant> {
  const base = { name: 'thumbmark', run, width: 280, height: 20 } as const;
  try {
    const canvas = createCanvas(ctx.env.global, DEFAULT_CANVAS.width, DEFAULT_CANVAS.height);
    const context = canvas ? context2d(canvas) : null;
    if (!canvas || !context) throw new Error('2d context is not available');
    canvas.width = base.width;
    canvas.height = base.height;
    const gradient = context.createLinearGradient(0, 0, canvas.width, canvas.height);
    gradient.addColorStop(0, 'red');
    gradient.addColorStop(1 / 6, 'orange');
    gradient.addColorStop(2 / 6, 'yellow');
    gradient.addColorStop(3 / 6, 'green');
    gradient.addColorStop(4 / 6, 'blue');
    gradient.addColorStop(5 / 6, 'indigo');
    gradient.addColorStop(1, 'violet');
    context.fillStyle = gradient;
    context.fillRect(0, 0, canvas.width, canvas.height);
    const randomText = 'Random Text WMwmil10Oo';
    context.font = '23.123px Arial';
    context.fillStyle = 'black';
    context.fillText(randomText, -5, 15);
    context.fillStyle = 'rgba(0, 0, 255, 0.5)';
    context.fillText(randomText, -3.3, 17.7);
    context.beginPath();
    context.moveTo(0, 0);
    context.lineTo((canvas.width * 2) / 7, canvas.height);
    context.strokeStyle = 'white';
    context.lineWidth = 2;
    context.stroke();
    const rgba = await emitBlob(
      ctx,
      MEDIA_TYPE.rgba8,
      rgbaBytes(context, canvas.width, canvas.height),
    );
    return { ...base, rgbaSha256: rgba.sha256, error: null };
  } catch (error) {
    return { ...base, rgbaSha256: null, error: errorOf(error) };
  }
}

/** ClientJS `getCanvasPrint` on a canvas of the default size (300×150). */
export async function clientjsCanvas(
  ctx: CollectContext,
  cores?: PngCores,
): Promise<ClientjsCanvasVariant> {
  const { width, height } = DEFAULT_CANVAS;
  try {
    const canvas = createCanvas(ctx.env.global, width, height);
    const context = canvas ? context2d(canvas) : null;
    if (!canvas || !context) throw new Error('2d context is not available');
    const txt = 'ClientJS,org <canvas> 1.0';
    context.textBaseline = 'top';
    context.font = "14px 'Arial'";
    context.textBaseline = 'alphabetic';
    context.fillStyle = '#f60';
    context.fillRect(125, 1, 62, 20);
    context.fillStyle = '#069';
    context.fillText(txt, 2, 15);
    context.fillStyle = 'rgba(102, 204, 0, 0.7)';
    context.fillText(txt, 4, 17);
    const bytes = await pngBytes(canvas);
    const png = await emitBlob(ctx, MEDIA_TYPE.png, bytes);
    await cores?.add(png.sha256, bytes);
    return { name: 'clientjs', width, height, pngSha256: png.sha256, error: null };
  } catch (error) {
    return { name: 'clientjs', width, height, pngSha256: null, error: errorOf(error) };
  }
}
