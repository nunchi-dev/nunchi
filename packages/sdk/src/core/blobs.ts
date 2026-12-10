import { PAYLOAD_LIMITS } from './payload.js';
import { sha256Hex } from './sha256.js';
import type { BlobInput, CollectedBlob } from './types.js';

export class BlobTooLargeError extends RangeError {
  override name = 'BlobTooLargeError';
}

function toBytes(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

/**
 * Collects the binary artifacts of a run, deduplicated by content. Refs are the SHA-256 of the
 * bytes, so the same artifact from two runs or two collectors is stored once.
 */
export class BlobSink {
  readonly #blobs = new Map<string, CollectedBlob>();

  constructor(private readonly maxBytes: number = PAYLOAD_LIMITS.maxInlineBlobBytes) {}

  async add(input: BlobInput): Promise<string> {
    const source = toBytes(input.data);
    if (source.byteLength > this.maxBytes) {
      throw new BlobTooLargeError(
        `blob of ${source.byteLength} bytes exceeds the ${this.maxBytes}-byte limit`,
      );
    }
    // Copy so that later writes to the caller's buffer cannot change stored evidence.
    const data = source.slice();
    const sha256 = await sha256Hex(data);
    if (!this.#blobs.has(sha256))
      this.#blobs.set(sha256, { sha256, mediaType: input.mediaType, data });
    return sha256;
  }

  /** Adds blobs collected elsewhere (a worker or an iframe) without hashing them again. */
  merge(blobs: readonly CollectedBlob[]): void {
    for (const blob of blobs) if (!this.#blobs.has(blob.sha256)) this.#blobs.set(blob.sha256, blob);
  }

  get(ref: string): CollectedBlob | undefined {
    return this.#blobs.get(ref);
  }

  list(refs?: Iterable<string>): CollectedBlob[] {
    if (!refs) return [...this.#blobs.values()];
    const out: CollectedBlob[] = [];
    for (const ref of new Set(refs)) {
      const blob = this.#blobs.get(ref);
      if (blob) out.push(blob);
    }
    return out;
  }
}
