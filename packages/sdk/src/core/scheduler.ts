import { BlobSink } from './blobs.js';
import { readProp } from './read.js';
import { registryIndex } from './registry.js';
import { failure, partition, type RunOptions, referencedBlobs, runCollector } from './runner.js';
import type { Collector, ExecContext, Phase, RunReport, SignalId, SignalResult } from './types.js';

/** Phases in execution order (plan §7.3). */
export const PHASE_ORDER: readonly Phase[] = ['t0', 't1', 't2', 't3', 't4', 't5', 'research'];

/**
 * Time budget per phase in milliseconds (plan §7.3). t0–t3 are targets for the 95th percentile;
 * t4 bounds an interaction-phase observation window, t5 one consent-gated read, research one
 * T4 experiment.
 */
export const PHASE_BUDGET_MS: Readonly<Record<Phase, number>> = Object.freeze({
  t0: 30,
  t1: 400,
  t2: 500,
  t3: 2000,
  t4: 10_000,
  t5: 10_000,
  research: 15_000,
});

/** Phases a page run includes by default. t4 (T2 signals) waits for user interaction. */
export const DEFAULT_PHASES: readonly Phase[] = ['t0', 't1', 't2', 't3', 't5', 'research'];

/** The collector's declared phase, or the default for its tier. */
export function phaseOf(collector: Collector): Phase {
  if (collector.phase) return collector.phase;
  switch (collector.tier) {
    case 'T4':
      return 'research';
    case 'T3':
      return 't5';
    case 'T2':
      return 't4';
    default:
      return 't1';
  }
}

export interface IdleDeadlineLike {
  readonly didTimeout: boolean;
  timeRemaining(): number;
}

/** Calls `callback` in an idle period, or after `timeoutMs` at the latest. */
export type IdleScheduler = (
  callback: (deadline: IdleDeadlineLike) => void,
  timeoutMs: number,
) => void;

/** `requestIdleCallback` where it exists (not in Safari or workers), a macrotask otherwise. */
export function defaultIdleScheduler(scope: object = globalThis): IdleScheduler {
  const requestIdle = readProp(scope, 'requestIdleCallback');
  if (typeof requestIdle === 'function') {
    return (callback, timeoutMs) => {
      (requestIdle as (cb: (d: IdleDeadlineLike) => void, o: { timeout: number }) => number).call(
        scope,
        callback,
        { timeout: Math.max(1, Math.round(timeoutMs)) },
      );
    };
  }
  return (callback) => {
    setTimeout(() => {
      const start = Date.now();
      callback({ didTimeout: false, timeRemaining: () => Math.max(0, 10 - (Date.now() - start)) });
    }, 0);
  };
}

export interface PhaseTiming {
  readonly phase: Phase;
  readonly budgetMs: number;
  /** Offset of the phase start from the start of the schedule. */
  readonly startMs: number;
  /** From the phase start until its last collector settled. */
  readonly ms: number;
  readonly collectors: number;
  readonly overBudget: boolean;
}

/** Work in another execution context (worker, service worker, iframe) run during phase t2. */
export type ContextRunner = () => Promise<RunReport>;

export interface ScheduleOptions extends RunOptions {
  /** Phases to run now; eligible collectors of other phases are returned as `deferred`. */
  readonly phases?: readonly Phase[];
  /** Runs in other execution contexts; their reports are merged and timed as phase t2. */
  readonly contextRunners?: readonly ContextRunner[];
  readonly idle?: IdleScheduler;
}

export interface ScheduleReport extends RunReport {
  readonly phases: readonly PhaseTiming[];
  /** Eligible collectors whose phase did not run (T2 signals before user interaction). */
  readonly deferred: readonly Collector[];
}

const CONTEXT_ORDER: Readonly<Record<ExecContext, number>> = {
  window: 0,
  worker: 1,
  sharedworker: 2,
  serviceworker: 3,
  iframe: 4,
};

/** Results in registry order, then by execution context: payloads stay deterministic. */
export function inResultOrder(results: readonly SignalResult[]): SignalResult[] {
  return [...results].sort(
    (a, b) =>
      registryIndex(a.id) - registryIndex(b.id) || CONTEXT_ORDER[a.ctx] - CONTEXT_ORDER[b.ctx],
  );
}

function whenIdle(idle: IdleScheduler, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => idle(() => resolve(), timeoutMs));
}

/** Whether the page's transient activation has ended (false where the browser does not say). */
function activationEnded(global: object): boolean {
  return readProp(readProp(readProp(global, 'navigator'), 'userActivation'), 'isActive') === false;
}

/**
 * Runs collectors phase by phase (plan §7.3). t0 runs first and together; t1, t2 and t3 overlap,
 * each collector starting in an idle period but no later than its phase budget, so a busy page
 * cannot starve the run; t4, t5 and research follow, research collectors one at a time.
 * Per-collector timeouts stay authoritative; phase budgets are measured and reported.
 */
export async function runSchedule(
  collectors: readonly Collector[],
  options: ScheduleOptions,
): Promise<ScheduleReport> {
  const blobs = options.blobs ?? new BlobSink();
  const runOptions: RunOptions = { ...options, blobs };
  const wanted = new Set(options.phases ?? DEFAULT_PHASES);
  const now = collectors.filter((collector) => wanted.has(phaseOf(collector)));
  const later = collectors.filter((collector) => !wanted.has(phaseOf(collector)));
  const parts = partition(now, runOptions);
  const eligible = parts.eligible;
  // The main run (default phases) is followed by the interaction phase: a collector of a phase
  // that runs now but needs user activation the page does not have yet (research-mode
  // audio.live.fft) waits for it instead of being skipped. Runs of given phases report the skip.
  const waitForActivation = options.phases === undefined;
  // A collector that runs only from the consent click (requires.consentCall) does not wait: any
  // first input would start it.
  const waits = (id: SignalId) =>
    parts.skipped.some((s) => s.id === id && s.reason === 'user-activation') &&
    !now.some((c) => c.id === id && c.requires?.consentCall === true);
  const waiting = waitForActivation ? now.filter((c) => waits(c.id)) : [];
  const skipped = waitForActivation ? parts.skipped.filter((s) => !waits(s.id)) : parts.skipped;
  // Collectors of a later phase run after the visitor interacted, with a fresh environment, and
  // their activation requirement is checked then. Checked now, before any interaction, it would
  // skip them instead of deferring them (hw.motion-sensors would never run).
  const deferredParts = partition([...later, ...waiting], {
    ...runOptions,
    env: { ...options.env, userActivation: true },
  });
  skipped.push(...deferredParts.skipped);
  const deferred: Collector[] = deferredParts.eligible;
  // Collectors that run only from the consent click start first (see below), outside the phases.
  const fromClick = eligible.filter((c) => c.requires?.consentCall === true);
  const byPhase = new Map<Phase, Collector[]>();
  for (const collector of eligible.filter((c) => !fromClick.includes(c))) {
    const phase = phaseOf(collector);
    byPhase.set(phase, [...(byPhase.get(phase) ?? []), collector]);
  }
  const idle = options.idle ?? defaultIdleScheduler(options.env.global);
  const origin = options.env.now();
  const results: SignalResult[] = [];
  const timings: PhaseTiming[] = [];

  const runOne = (collector: Collector): Promise<SignalResult> =>
    runCollector(collector, runOptions).catch((error: unknown) =>
      failure(collector, options.context, error, 0, false),
    );

  // Research collectors measure timing (render.gpu-timing) or play sound: one at a time, so that
  // one does not add noise to another's measurement.
  const inTurn = async (list: readonly Collector[], budgetMs: number, useIdle: boolean) => {
    for (const collector of list) {
      if (useIdle) await whenIdle(idle, budgetMs);
      if (options.stop?.aborted) return;
      results.push(await runOne(collector));
    }
  };

  const runPhase = async (phase: Phase, useIdle: boolean): Promise<void> => {
    if (!wanted.has(phase) || options.stop?.aborted) return;
    const list = byPhase.get(phase) ?? [];
    const runners = phase === 't2' ? (options.contextRunners ?? []) : [];
    if (list.length === 0 && runners.length === 0) return;
    const budgetMs = PHASE_BUDGET_MS[phase];
    const start = options.env.now();
    const tasks: Promise<unknown>[] =
      phase === 'research'
        ? [inTurn(list, budgetMs, useIdle)]
        : list.map(async (collector) => {
            if (useIdle) await whenIdle(idle, budgetMs);
            if (options.stop?.aborted) return;
            results.push(await runOne(collector));
          });
    // Skips from other contexts are not merged: `skipped` carries no context, so a worker's
    // `context` or `unsupported` skip would contradict the window's result for the same id.
    for (const runner of runners) {
      tasks.push(
        runner().then(
          (report) => {
            results.push(...report.results);
            blobs.merge(report.blobs);
          },
          () => undefined,
        ),
      );
    }
    await Promise.all(tasks);
    const ms = options.env.now() - start;
    timings.push({
      phase,
      budgetMs,
      startMs: start - origin,
      ms,
      collectors: list.length + runners.length,
      overBudget: ms > budgetMs,
    });
  };

  // The consent click is what lets these collectors run (audio.acoustic-response plays a sound), and
  // the browser counts it only for a few seconds: they start at once, before any phase and without
  // waiting for idle periods, one at a time, and each is skipped if the click no longer counts
  // right before it starts.
  for (const collector of fromClick) {
    if (options.stop?.aborted) break;
    if (activationEnded(options.env.global)) {
      skipped.push({ id: collector.id, reason: 'user-activation' });
      continue;
    }
    results.push(await runOne(collector));
  }

  await runPhase('t0', false);
  await Promise.all([runPhase('t1', true), runPhase('t2', true), runPhase('t3', true)]);
  for (const phase of ['t4', 't5', 'research'] as const) await runPhase(phase, true);

  timings.sort((a, b) => PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase));
  const ordered = inResultOrder(results);
  return {
    results: ordered,
    skipped,
    blobs: blobs.list(referencedBlobs(ordered)),
    phases: timings,
    deferred,
  };
}
