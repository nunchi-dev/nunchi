import type { BlobInfo } from '../../../src/collectors/_shared/blob.js';
import { sha256, toHex } from '../../../src/collectors/_shared/sha256.js';
import type { CollectContext, ExecContext, Tier } from '../../../src/core/types.js';
import { type FakeEnvironmentOptions, fakeEnvironment } from '../../fake-env.js';

/** A blob as W1's `attachBlob` stores it, kept for assertions. */
export interface AttachedBlob extends BlobInfo {
  readonly data: Uint8Array;
}

function bytesOf(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}

/**
 * A collect context over injected globals with W1 core's `attachBlob` (SHA-256 ref), recording
 * every attached blob in `sunk`. Replaced by W1's `fakeContext` once that core is on main.
 */
export function testContext(
  global: object,
  options: FakeEnvironmentOptions & {
    readonly consentTier?: Tier;
    readonly grantedPermissions?: readonly string[];
    readonly context?: ExecContext;
    readonly signal?: AbortSignal;
    readonly deadline?: number;
  } = {},
): CollectContext & {
  attachBlob(blob: { mediaType: string; data: ArrayBuffer | ArrayBufferView }): Promise<string>;
  readonly sunk: AttachedBlob[];
} {
  const sunk: AttachedBlob[] = [];
  return {
    env: fakeEnvironment(global, options),
    context: options.context ?? 'window',
    consentTier: options.consentTier ?? 'T1',
    grantedPermissions: options.grantedPermissions ?? [],
    signal: options.signal ?? new AbortController().signal,
    deadline: options.deadline ?? Number.POSITIVE_INFINITY,
    async attachBlob({ mediaType, data }) {
      const bytes = bytesOf(data).slice();
      const ref = toHex(sha256(bytes));
      sunk.push({
        sha256: ref,
        bytes: bytes.byteLength,
        mediaType: mediaType as BlobInfo['mediaType'],
        data: bytes,
      });
      return ref;
    },
    sunk,
  };
}
