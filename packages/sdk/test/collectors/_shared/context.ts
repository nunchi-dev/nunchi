import type { EvidenceBlob } from '../../../src/collectors/_shared/blob.js';
import type { CollectContext, ExecContext, Tier } from '../../../src/core/types.js';
import { type FakeEnvironmentOptions, fakeEnvironment } from '../../fake-env.js';

/** A collect context over injected globals, with a blob sink that records every blob. */
export function testContext(
  global: object,
  options: FakeEnvironmentOptions & {
    readonly consentTier?: Tier;
    readonly context?: ExecContext;
    readonly signal?: AbortSignal;
  } = {},
): CollectContext & {
  readonly blobs: { put(blob: EvidenceBlob): void };
  readonly sunk: EvidenceBlob[];
} {
  const sunk: EvidenceBlob[] = [];
  return {
    env: fakeEnvironment(global, options),
    context: options.context ?? 'window',
    consentTier: options.consentTier ?? 'T1',
    signal: options.signal ?? new AbortController().signal,
    blobs: { put: (blob) => sunk.push(blob) },
    sunk,
  };
}
