import { BlobSink } from './blobs.js';
import { CollectorTimeoutError, toSignalError } from './errors.js';
import { runKey } from './stable.js';
import { isTierAllowed } from './tier.js';
import { timeLimit } from './time-limit.js';
import type {
  BlobInput,
  CollectEnvironment,
  Collector,
  ExecContext,
  RunReport,
  SignalId,
  SignalResult,
  SkippedCollector,
  SkipReason,
  Tier,
} from './types.js';

export interface RunOptions {
  readonly env: CollectEnvironment;
  readonly context: ExecContext;
  /** Highest tier the visitor consented to; collectors above it are skipped. */
  readonly consentTier: Tier;
  /** Permissions the visitor granted through the consent UI. */
  readonly grantedPermissions?: readonly string[];
  /**
   * Signals the collection plan asked for (docs/specs/dedup.md). When set, every other collector
   * is skipped with reason `plan`; when absent, every eligible collector runs.
   */
  readonly only?: readonly SignalId[];
  /** Receives the blobs collectors attach. `runCollectors` creates one when absent. */
  readonly blobs?: BlobSink;
  /**
   * Stops the run: once it aborts, no further collector starts, and those under way are told by
   * the signal of their context, cleaned up and not waited for.
   */
  readonly stop?: AbortSignal;
  /**
   * The run is `collectAfterConsent`'s, called from the visitor's consent click. Collectors that
   * require `consentCall` are skipped with reason `user-activation` in every other run, and in this
   * one when `transientActivation` is false.
   */
  readonly consentCall?: boolean;
  /**
   * `navigator.userActivation.isActive` when the run was called: whether the call came from a
   * click or key press that the browser still counts. Absent where the API is missing.
   */
  readonly transientActivation?: boolean;
}

/** Splits collectors into the eligible ones and the skipped ones with their reason. */
export function partition(
  collectors: readonly Collector[],
  options: RunOptions,
): { eligible: Collector[]; skipped: SkippedCollector[] } {
  const eligible: Collector[] = [];
  const skipped: SkippedCollector[] = [];
  for (const collector of collectors) {
    const reason = skipReason(collector, options);
    if (reason === null) eligible.push(collector);
    else skipped.push({ id: collector.id, reason });
  }
  return { eligible, skipped };
}

/** Blob refs referenced by the results, in first-seen order. */
export function referencedBlobs(results: readonly SignalResult[]): string[] {
  const refs = new Set<string>();
  for (const result of results) for (const ref of result.blobRefs ?? []) refs.add(ref);
  return [...refs];
}

/**
 * Runs every eligible collector concurrently. A collector can never break the run: failures,
 * timeouts and thrown non-errors are recorded in its result, and cleanup always runs.
 */
export async function runCollectors(
  collectors: readonly Collector[],
  options: RunOptions,
): Promise<RunReport> {
  const blobs = options.blobs ?? new BlobSink();
  const withSink = { ...options, blobs };
  const { eligible, skipped } = partition(collectors, withSink);
  const settled = await Promise.allSettled(eligible.map((c) => runCollector(c, withSink)));
  const results = settled.map((outcome, index): SignalResult => {
    if (outcome.status === 'fulfilled') return outcome.value;
    const collector = eligible[index] as Collector;
    return failure(collector, options.context, outcome.reason, 0, false);
  });
  return { results, skipped, blobs: blobs.list(referencedBlobs(results)) };
}

/** Why a collector must not run under these options, or `null` when it may run. */
export function skipReason(collector: Collector, options: RunOptions): SkipReason | null {
  if (!isTierAllowed(collector.tier, options.consentTier)) return 'consent';
  if (options.only && !options.only.includes(collector.id)) return 'plan';
  if (!collector.contexts.includes(options.context)) return 'context';
  const requires = collector.requires;
  if (requires?.secureContext && !options.env.isSecureContext) return 'secure-context';
  if (requires?.crossOriginIsolated && !options.env.crossOriginIsolated) {
    return 'cross-origin-isolation';
  }
  // It runs only from collectAfterConsent, called in the consent click itself: a call outside it,
  // or one made when the click no longer counts as an activation, is not that click.
  if (requires?.consentCall && (!options.consentCall || options.transientActivation === false)) {
    return 'user-activation';
  }
  if (requires?.userActivation && !options.env.userActivation) return 'user-activation';
  const granted = options.grantedPermissions ?? [];
  if (requires?.permission?.some((permission) => !granted.includes(permission))) {
    return 'permission';
  }
  if (collector.supports && !isSupported(collector, options.env)) return 'unsupported';
  return null;
}

/** A throwing feature test counts as unsupported: probing must never break the run. */
function isSupported(collector: Collector, env: CollectEnvironment): boolean {
  try {
    return collector.supports?.(env) !== false;
  } catch {
    return false;
  }
}

/** Runs one collector `repeat` times (default 1) and records timing and run-to-run stability. */
export async function runCollector(
  collector: Collector,
  options: RunOptions,
): Promise<SignalResult> {
  const runs = Math.max(1, Math.floor(collector.repeat ?? 1));
  const sink = options.blobs ?? new BlobSink();
  const refs = new Set<string>();
  const started = options.env.now();
  try {
    const values: unknown[] = [];
    for (let run = 0; run < runs; run++) {
      // The first run is set up now, at `started`; a repeated run when the one before it ended.
      const setUpAt = run === 0 ? started : options.env.now();
      values.push(await collectOnce(collector, options, sink, refs, setUpAt));
    }
    const ms = options.env.now() - started;
    const base = {
      id: collector.id,
      v: collector.version,
      ctx: options.context,
      ok: true,
      err: null,
      ms,
      raw: values[0],
      runs,
      ...(refs.size > 0 ? { blobRefs: [...refs] } : {}),
    } as const;
    if (runs === 1) return base;
    const first = runKey(values[0]);
    const stable = values.every((value) => runKey(value) === first);
    return stable
      ? { ...base, stableAcrossRuns: true }
      : { ...base, rawRuns: values, stableAcrossRuns: false };
  } catch (error) {
    const timedOut = error instanceof CollectorTimeoutError;
    return failure(collector, options.context, error, options.env.now() - started, timedOut);
  } finally {
    await cleanupQuietly(collector);
  }
}

function collectOnce(
  collector: Collector,
  options: RunOptions,
  sink: BlobSink,
  refs: Set<string>,
  setUpAt: number,
): Promise<unknown> {
  const controller = new AbortController();
  const attachBlob = async (blob: BlobInput): Promise<string> => {
    if (controller.signal.aborted)
      throw new CollectorTimeoutError(collector.id, collector.timeoutMs);
    const ref = await sink.add(blob);
    refs.add(ref);
    return ref;
  };
  const { stop } = options;
  return new Promise<unknown>((resolve, reject) => {
    if (stop?.aborted) {
      reject(stop.reason);
      return;
    }
    const deadline = setUpAt + collector.timeoutMs;
    const inTime = timeLimit(collector.timeoutMs, () => {
      stop?.removeEventListener('abort', onStop);
      controller.abort();
      reject(new CollectorTimeoutError(collector.id, collector.timeoutMs));
    });
    const onStop = () => {
      done();
      controller.abort(stop?.reason);
      reject(stop?.reason);
    };
    const done = () => {
      inTime();
      stop?.removeEventListener('abort', onStop);
    };
    stop?.addEventListener('abort', onStop, { once: true });
    // collect() starts now, with its time limit. A microtask later, every collector started in
    // the same turn would first do its synchronous work (rendering) on this one's time. The
    // executor turns a synchronous throw into a rejection.
    new Promise<unknown>((settle) =>
      settle(
        collector.collect({
          env: options.env,
          context: options.context,
          consentTier: options.consentTier,
          grantedPermissions: options.grantedPermissions ?? [],
          signal: controller.signal,
          deadline,
          attachBlob,
        }),
      ),
    ).then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error);
      },
    );
  });
}

export function failure(
  collector: Collector,
  context: ExecContext,
  error: unknown,
  ms: number,
  timedOut: boolean,
): SignalResult {
  const base = {
    id: collector.id,
    v: collector.version,
    ctx: context,
    ok: false,
    err: toSignalError(error),
    ms,
  } as const;
  return timedOut ? { ...base, timedOut: true } : base;
}

async function cleanupQuietly(collector: Collector): Promise<void> {
  if (!collector.cleanup) return;
  try {
    await collector.cleanup();
  } catch {
    // A failing cleanup must never mask the collection result.
  }
}
