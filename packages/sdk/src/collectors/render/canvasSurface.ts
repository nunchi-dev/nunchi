import { readProp } from '../../core/read.js';
import { decodeDataUrl } from '../_shared/blob.js';
import { globalFunction } from '../_shared/util.js';

export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
export type Canvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * A canvas of the given size: an `HTMLCanvasElement` (never attached) where a document exists, an
 * `OffscreenCanvas` in workers.
 */
export function createCanvas(global: object, width: number, height: number): AnyCanvas | null {
  const doc = readProp(global, 'document');
  const create = readProp(doc, 'createElement');
  if (typeof create === 'function') {
    const canvas = (create as (tag: string) => HTMLCanvasElement).call(doc, 'canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  const Offscreen = globalFunction<typeof OffscreenCanvas>(global, 'OffscreenCanvas');
  return Offscreen ? new Offscreen(width, height) : null;
}

export function context2d(canvas: AnyCanvas): Canvas2D | null {
  return canvas.getContext('2d') as Canvas2D | null;
}

/**
 * PNG bytes exactly as the browser encodes them: `toDataURL('image/png')` on an element (what
 * FingerprintJS and most vendors read), `convertToBlob` on an OffscreenCanvas. Throws when the
 * browser returns something other than a PNG (for example `data:,`).
 */
export async function pngBytes(canvas: AnyCanvas): Promise<Uint8Array<ArrayBuffer>> {
  if ('toDataURL' in canvas && typeof canvas.toDataURL === 'function') {
    const url = canvas.toDataURL('image/png');
    const decoded = decodeDataUrl(url);
    if (decoded?.mediaType !== 'image/png') {
      throw new Error(`toDataURL returned ${url.slice(0, 32)}`);
    }
    return decoded.data;
  }
  const blob = await (canvas as OffscreenCanvas).convertToBlob({ type: 'image/png' });
  if (blob.type !== 'image/png') throw new Error(`convertToBlob returned ${blob.type}`);
  const data = new Uint8Array(blob.size);
  data.set(new Uint8Array(await blob.arrayBuffer()));
  return data;
}

/** `getImageData` RGBA8 of the whole canvas, row-major, top row first. */
export function rgbaBytes(
  context: Canvas2D,
  width: number,
  height: number,
): Uint8Array<ArrayBuffer> {
  const pixels = context.getImageData(0, 0, width, height).data;
  const data = new Uint8Array(pixels.length);
  data.set(pixels);
  return data;
}
