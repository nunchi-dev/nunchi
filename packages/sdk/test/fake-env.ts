import { BlobSink } from '../src/core/blobs.js';
import type { CollectContext, CollectEnvironment, ExecContext, Tier } from '../src/core/types.js';

export interface FakeEnvironmentOptions {
  readonly isSecureContext?: boolean;
  readonly crossOriginIsolated?: boolean;
  readonly userActivation?: boolean;
  /** Milliseconds the fake clock advances on every now() call. */
  readonly tickMs?: number;
}

/** A deterministic environment: injected globals and a clock that advances by `tickMs`. */
export function fakeEnvironment(
  global: object,
  options: FakeEnvironmentOptions = {},
): CollectEnvironment {
  let clock = 0;
  const tick = options.tickMs ?? 5;
  return {
    global,
    now: () => {
      clock += tick;
      return clock;
    },
    isSecureContext: options.isSecureContext ?? true,
    crossOriginIsolated: options.crossOriginIsolated ?? false,
    userActivation: options.userActivation ?? false,
  };
}

export interface FakeContextOptions extends FakeEnvironmentOptions {
  readonly context?: ExecContext;
  readonly consentTier?: Tier;
  readonly grantedPermissions?: readonly string[];
  readonly signal?: AbortSignal;
  /** The run's time limit on the env clock; none by default. */
  readonly deadline?: number;
  /** Receives attached blobs; a fresh sink by default. */
  readonly blobs?: BlobSink;
}

/** A CollectContext over fake globals, for calling `collector.collect()` directly. */
export function fakeContext(global: object, options: FakeContextOptions = {}): CollectContext {
  const sink = options.blobs ?? new BlobSink();
  return {
    env: fakeEnvironment(global, options),
    context: options.context ?? 'window',
    consentTier: options.consentTier ?? 'T1',
    grantedPermissions: options.grantedPermissions ?? [],
    signal: options.signal ?? new AbortController().signal,
    deadline: options.deadline ?? Number.POSITIVE_INFINITY,
    attachBlob: (blob) => sink.add(blob),
  };
}
