import type { Cost, SignalId, Stability, Tier } from '../generated/signals.js';

export type { Cost, SignalId, Stability, Tier };

/** Where a collector runs. CSS-only probes are observed by the server, not by the SDK. */
export type ExecContext = 'window' | 'worker' | 'sharedworker' | 'serviceworker' | 'iframe';

export interface CollectorRequirements {
  readonly secureContext?: boolean;
  readonly userActivation?: boolean;
  readonly crossOriginIsolated?: boolean;
  /** Permissions the visitor must have granted through the consent UI (T3 signals). */
  readonly permission?: readonly string[];
}

/** Everything a collector may read. Injected so that collectors are testable without a browser. */
export interface CollectEnvironment {
  /** Global scope to read web APIs from: window, a worker scope or a test fake. */
  readonly global: object;
  /** Monotonic clock in milliseconds (performance.now in browsers). */
  readonly now: () => number;
  readonly isSecureContext: boolean;
  readonly crossOriginIsolated: boolean;
  /** Whether the page has had user activation (sticky). */
  readonly userActivation: boolean;
}

export interface CollectContext {
  readonly env: CollectEnvironment;
  readonly context: ExecContext;
  readonly consentTier: Tier;
  /** Aborted when the collector times out. Long-running collectors must stop when it fires. */
  readonly signal: AbortSignal;
}

/** A collector reads one registry signal. Its metadata must match registry/signals.yaml. */
export interface Collector<T = unknown> {
  readonly id: SignalId;
  /** Mirrors the registry entry's `version`; bump when collection logic or raw shape changes. */
  readonly version: number;
  readonly tier: Tier;
  readonly stability: Stability;
  readonly cost: Cost;
  readonly contexts: readonly ExecContext[];
  readonly requires?: CollectorRequirements;
  readonly timeoutMs: number;
  /** Number of runs used to detect per-call noise (canvas, audio). Defaults to 1. */
  readonly repeat?: number;
  /**
   * Feature test without side effects. Returning false (or throwing) skips the collector with
   * reason `unsupported`, so a missing API is never confused with a failure.
   */
  supports?(env: CollectEnvironment): boolean;
  collect(ctx: CollectContext): Promise<T>;
  /** Always called after the runs finish, also on failure: release audio, GPU and worker resources. */
  cleanup?(): Promise<void>;
}

export interface SignalError {
  readonly name: string;
  readonly message: string;
}

/** One collector's outcome. Mirrors `$defs.signalResult` in schemas/collect-payload.schema.json. */
export interface SignalResult<T = unknown> {
  readonly id: SignalId;
  readonly v: number;
  readonly ctx: ExecContext;
  readonly ok: boolean;
  readonly err: SignalError | null;
  readonly ms: number;
  readonly timedOut?: boolean;
  /** Raw value of the first run, exactly as observed. */
  readonly raw?: T;
  /** Every run's raw value; present only when repeated runs disagreed (noise evidence). */
  readonly rawRuns?: readonly T[];
  readonly runs?: number;
  readonly stableAcrossRuns?: boolean | null;
}

export type SkipReason =
  | 'consent'
  | 'context'
  | 'secure-context'
  | 'cross-origin-isolation'
  | 'user-activation'
  | 'permission'
  | 'unsupported'
  | 'plan';

export interface SkippedCollector {
  readonly id: SignalId;
  /** Execution context that skipped the collector; absent means `window`. */
  readonly ctx?: ExecContext;
  readonly reason: SkipReason;
}

export interface RunReport {
  readonly results: readonly SignalResult[];
  readonly skipped: readonly SkippedCollector[];
}
