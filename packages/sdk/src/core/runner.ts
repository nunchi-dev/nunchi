import { CollectorTimeoutError, toSignalError } from './errors.js';
import { stableStringify } from './stable.js';
import { isTierAllowed } from './tier.js';
import type {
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
}

/**
 * Runs every eligible collector concurrently. A collector can never break the run: failures,
 * timeouts and thrown non-errors are recorded in its result, and cleanup always runs.
 */
export async function runCollectors(
  collectors: readonly Collector[],
  options: RunOptions,
): Promise<RunReport> {
  const eligible: Collector[] = [];
  const skipped: SkippedCollector[] = [];
  for (const collector of collectors) {
    const reason = skipReason(collector, options);
    if (reason === null) eligible.push(collector);
    else skipped.push({ id: collector.id, reason });
  }
  const settled = await Promise.allSettled(eligible.map((c) => runCollector(c, options)));
  const results = settled.map((outcome, index): SignalResult => {
    if (outcome.status === 'fulfilled') return outcome.value;
    const collector = eligible[index] as Collector;
    return failure(collector, options.context, outcome.reason, 0, false);
  });
  return { results, skipped };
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
  const started = options.env.now();
  try {
    const values: unknown[] = [];
    for (let run = 0; run < runs; run++) values.push(await collectOnce(collector, options));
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
    } as const;
    if (runs === 1) return base;
    const first = stableStringify(values[0]);
    const stable = values.every((value) => stableStringify(value) === first);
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

function collectOnce(collector: Collector, options: RunOptions): Promise<unknown> {
  const controller = new AbortController();
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new CollectorTimeoutError(collector.id, collector.timeoutMs));
    }, collector.timeoutMs);
    // Promise.resolve().then(...) turns synchronous throws inside collect() into rejections.
    Promise.resolve()
      .then(() =>
        collector.collect({
          env: options.env,
          context: options.context,
          consentTier: options.consentTier,
          signal: controller.signal,
        }),
      )
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
  });
}

function failure(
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
