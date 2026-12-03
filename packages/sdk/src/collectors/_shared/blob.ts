import { readProp } from '../../core/read.js';
import type { CollectContext } from '../../core/types.js';
import { sha256Hex } from './sha256.js';

/** Media types from the evidence-bundle specification ("Lossless formats"). */
export const MEDIA_TYPE = {
  /** `toDataURL('image/png')` or `convertToBlob({ type: 'image/png' })` bytes as returned. */
  png: 'image/png',
  /**
   * RGBA8, row-major, in the row order the API returned (getImageData: top row first; WebGL
   * readPixels: bottom row first, stated by `rowOrder` in the raw record); width and height in the
   * raw record.
   */
  rgba8: 'application/vnd.nunchi.rgba8',
  /** Audio samples, float32 little-endian, one blob per channel. */
  pcmF32le: 'application/vnd.nunchi.pcm-f32le',
  /**
   * Float32 little-endian arrays that are not audio samples (FFT bins, shader output). Proposed in
   * docs/proposals/W2-contract.md; length and meaning live in the raw record.
   */
  f32le: 'application/vnd.nunchi.f32le',
} as const;

export type BlobMediaType = (typeof MEDIA_TYPE)[keyof typeof MEDIA_TYPE];

/** How a raw record points at binary evidence: content address, size and type. */
export interface BlobInfo {
  /** Lowercase hex SHA-256 of the bytes: also the blob's ref in the payload. */
  readonly sha256: string;
  readonly bytes: number;
  readonly mediaType: BlobMediaType;
}

/** W1 core's `CollectContext.attachBlob`: stores the bytes for the run and resolves to the ref. */
type AttachBlob = (blob: {
  readonly mediaType: string;
  readonly data: ArrayBuffer | ArrayBufferView;
}) => Promise<string>;

/**
 * `ctx.attachBlob` of track W1's core, looked up structurally until that core is on main; then
 * collectors call it directly and this helper and the local SHA-256 go away.
 */
function attachBlobOf(ctx: CollectContext): AttachBlob | null {
  const attach = readProp(ctx, 'attachBlob');
  return typeof attach === 'function' ? (attach as AttachBlob).bind(ctx) : null;
}

/**
 * Attaches `data` to the run and returns its descriptor. The ref is the SHA-256 of the bytes
 * (agreed in nunchi-dev/nunchi#10), so repeated runs with identical bytes stay identical and raw
 * records name their blobs as `<name>Sha256`.
 */
export async function emitBlob(
  ctx: CollectContext,
  mediaType: BlobMediaType,
  data: Uint8Array<ArrayBuffer>,
): Promise<BlobInfo> {
  const attach = attachBlobOf(ctx);
  const sha256 = attach ? await attach({ mediaType, data }) : await sha256Hex(data);
  return { sha256, bytes: data.byteLength, mediaType };
}

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Float32 values as little-endian bytes, independent of the platform's byte order. */
export function float32LE(values: Float32Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(values.length * 4);
  if (LITTLE_ENDIAN) {
    out.set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength));
    return out;
  }
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) view.setFloat32(i * 4, values[i] ?? 0, true);
  return out;
}

/** Bytes of a `data:` URL, or `null` when it is not one. */
export function decodeDataUrl(
  url: string,
): { readonly mediaType: string; readonly data: Uint8Array<ArrayBuffer> } | null {
  const comma = url.indexOf(',');
  if (!url.startsWith('data:') || comma < 0) return null;
  const header = url.slice(5, comma);
  const base64 = header.endsWith(';base64');
  const mediaType = (base64 ? header.slice(0, -';base64'.length) : header) || 'text/plain';
  const payload = url.slice(comma + 1);
  if (!base64) {
    const text = new TextEncoder().encode(decodeURIComponent(payload));
    const data = new Uint8Array(text.byteLength);
    data.set(text);
    return { mediaType, data };
  }
  const binary = atob(payload);
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return { mediaType, data };
}
