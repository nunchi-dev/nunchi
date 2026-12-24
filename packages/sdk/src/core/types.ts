import type { Cost, SignalId, Stability, Tier } from '../generated/signals.js';

export type { Cost, SignalId, Stability, Tier };

/** Where a collector runs. CSS-only probes are observed by the server, not by the SDK. */
export type ExecContext = 'window' | 'worker' | 'sharedworker' | 'serviceworker' | 'iframe';

/**
 * Scheduling phase (plan §7.3). t0: synchronous reads; t1: asynchronous main-thread work;
 * t2: workers and iframes; t3: network probes; t4: after user interaction (T2); t5: after
 * consent (T3); research: T4 experiments.
 */
export type Phase = 't0' | 't1' | 't2' | 't3' | 't4' | 't5' | 'research';

export interface CollectorRequirements {
  readonly secureContext?: boolean;
  readonly userActivation?: boolean;
  readonly crossOriginIsolated?: boolean;
  /** Permissions the visitor must have granted through the consent UI (T3 signals). */
  readonly permission?: readonly string[];
  /**
   * Runs only from `collectAfterConsent`, called in the visitor's consent click (checked with
   * `navigator.userActivation.isActive` where the browser has it): never in `collect()` or its
   * interaction phase, where any first key or pointer input would start it. Skipped there with
   * reason `user-activation`, and not deferred to the interaction phase.
   */
  readonly consentCall?: boolean;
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

/** A binary artifact attached to a result instead of a large array in `raw` (ADR 0002). */
export interface BlobInput {
  /** Media type, e.g. `image/png` or `application/vnd.nunchi.events+json`. */
  readonly mediaType: string;
  readonly data: ArrayBuffer | ArrayBufferView;
}

export interface CollectContext {
  readonly env: CollectEnvironment;
  readonly context: ExecContext;
  readonly consentTier: Tier;
  /**
   * What the visitor granted through the consent UI (the payload's `grantedPermissions`). A
   * collector whose default run leaves nothing behind reads it to do the part that needs consent,
   * for example a stored identifier.
   */
  readonly grantedPermissions: readonly string[];
  /**
   * Aborted when the collector times out or the run is stopped. Long-running collectors must stop
   * when it fires.
   */
  readonly signal: AbortSignal;
  /**
   * When the runner's time limit for this run ends, on the clock of `env.now()`. The limit starts
   * as `collect()` is called. A collector that waits for something open-ended measures against
   * this and returns what it has shortly before.
   */
  readonly deadline: number;
  /**
   * Attaches a binary artifact and resolves to its ref: the lowercase hex SHA-256 of the bytes.
   * Put the ref into `raw` where the artifact belongs; because refs are content addresses,
   * repeated runs with identical bytes stay identical. Rejects above the blob size limit.
   */
  attachBlob(blob: BlobInput): Promise<string>;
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
  /** Scheduling phase; defaults by tier (T1 → t1, T2 → t4, T3 → t5, T4 → research). */
  readonly phase?: Phase;
  /**
   * Fixed collection parameters (probe lists, inputs). Part of the reproducibility contract:
   * they must equal the registry entry's `params` (ADR 0002).
   */
  readonly params?: Readonly<Record<string, unknown>>;
  /**
   * Feature test without side effects. Returning false (or throwing) skips the collector with
   * reason `unsupported`, so a missing API is never confused with a failure.
   */
  supports?(env: CollectEnvironment): boolean;
  /**
   * Starts passive observation for collectors that summarise a stream (behaviour, pointer):
   * called when a session starts, before the collector's phase runs, so that events before the
   * first interaction are seen. Passive listeners only: never prompts or other side effects.
   */
  observe?(env: CollectEnvironment): void;
  /**
   * Ends what `observe` started and forgets what it saw: called when the run is stopped, so that
   * nothing is recorded, or sent by a later run, without the visitor's consent.
   */
  unobserve?(env: CollectEnvironment): void;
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
  /** Refs (SHA-256) of the blobs this result's raw values point to. */
  readonly blobRefs?: readonly string[];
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

/** A blob collected during a run, keyed by the SHA-256 of its bytes. */
export interface CollectedBlob {
  /** Lowercase hex SHA-256 of `data`; also the ref used in `blobRefs`. */
  readonly sha256: string;
  readonly mediaType: string;
  readonly data: Uint8Array;
}

export interface RunReport {
  readonly results: readonly SignalResult[];
  readonly skipped: readonly SkippedCollector[];
  /** Blobs referenced by the results, deduplicated by content. */
  readonly blobs: readonly CollectedBlob[];
}
