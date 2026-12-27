import { toSignalError } from '../../core/errors.js';
import { readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

/**
 * A collector with the `params` field of track W1's core (collection parameters, equal to the
 * registry entry's `params`). The alias goes away once that core is on main.
 */
export type ParamCollector<T> = Collector<T> & {
  readonly params?: Readonly<Record<string, unknown>>;
};

/** A finite number as observed, or `null`: non-finite numbers never go into JSON raw values. */
export function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Error name and message exactly as thrown, for per-item failures inside one raw record. */
export function errorOf(error: unknown): SignalError {
  return toSignalError(error);
}

/**
 * SpiderMonkey exposes the non-standard `InternalError` constructor in windows and workers. The
 * check only steers around Gecko-specific side effects (a console deprecation warning, a DRM
 * notification bar); it is never recorded as a signal.
 */
export function isGecko(global: object): boolean {
  return typeof readProp(global, 'InternalError') === 'function';
}

/** A constructor or function found on the global object, or `null`. */
export function globalFunction<T>(global: object, ...names: readonly string[]): T | null {
  for (const name of names) {
    const value = readProp(global, name);
    if (typeof value === 'function') return value as T;
  }
  return null;
}

export function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

type PostTask = (callback: () => void, options: { readonly priority: string }) => unknown;

/**
 * Lets every more urgent task run first: the page's own and those of lighter collectors (a render
 * that completed, a decode, a media query). Heavy collectors (WebGL contexts, canvas text, font
 * probing) call it before each heavy step, so they take the main thread only when nothing else
 * waits; with ordinary tasks they took turns with the waiting collectors, which then timed out in
 * a cold Firefox. A background-priority task of the Prioritized Task Scheduling API where it
 * exists (Chromium, Firefox), else a `MessageChannel` message rather than `setTimeout(0)`, which
 * browsers clamp to a second or more in background tabs.
 */
export function yieldToPage(): Promise<void> {
  const scheduler = readProp(globalThis, 'scheduler');
  const postTask = readProp(scheduler, 'postTask');
  if (typeof postTask === 'function') {
    try {
      const task = (postTask as PostTask).call(scheduler, () => undefined, {
        priority: 'background',
      });
      if (isThenable<unknown>(task)) {
        return Promise.resolve(task).then(
          () => undefined,
          () => undefined,
        );
      }
    } catch {
      // An engine that rejects the call falls back to a message task.
    }
  }
  if (typeof MessageChannel !== 'function') return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * Throws an `AbortError` once the run was aborted. The runner aborts when the run times out and
 * then reports the signal as timed out and runs `cleanup()`, so whatever the collector still did
 * would only block the page: a long collector calls this before each heavy step.
 */
export function stopIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw Object.assign(new Error('the run was aborted'), { name: 'AbortError' });
  }
}

/**
 * `yieldToPage()`, then `stopIfAborted(signal)`. A background-priority task can wait longer than
 * the run's timeout on a busy page, so the heavy step after it must not start once the run is
 * over (review sdk-render-r2-1).
 */
export async function yieldOrAbort(signal: AbortSignal): Promise<void> {
  await yieldToPage();
  stopIfAborted(signal);
}

/** Work in milliseconds after which `slicedYield` lets the page run: under a 50 ms long task. */
export const YIELD_SLICE_MS = 32;

/**
 * A yield for a loop of many short steps (font probing). The first call is
 * `yieldOrAbort(signal)`, so the loop starts in a task of its own; a later call yields only once
 * `sliceMs` of work ran since the last yield, and otherwise just checks `signal`. WebKit has no
 * `scheduler.postTask`, and there every yield is a message task that arrives some 15–30 ms later,
 * so yielding before each of the ~50 font chunks kept render.fonts open for 1.8 s while its
 * layouts took under 150 ms. A task that runs the loop cannot have started before the last yield
 * resumed, so no such task runs longer than `sliceMs` and one step. Heavy single steps (a WebGL
 * context, a canvas image) keep `yieldOrAbort`: each still gets a task of its own.
 */
export function slicedYield(
  signal: AbortSignal,
  now: () => number,
  sliceMs: number = YIELD_SLICE_MS,
): () => Promise<void> {
  let resumedAt = Number.NEGATIVE_INFINITY;
  return async () => {
    if (now() - resumedAt >= sliceMs) {
      await yieldToPage();
      resumedAt = now();
    }
    stopIfAborted(signal);
  };
}

/**
 * Timeout of a collector that waits on the event loop: a render, a decode, a media query or an
 * event. Plan §7.3 isolates collectors with per-run timeouts and measures the phase budgets; it
 * does not enforce them. The runner starts every collector at once on one main thread, so such a
 * collector settles only after the main-thread work of the others: 3–8 s for the whole T1 set in
 * a cold Firefox under CPU load (each WebGL context 0.7–1.5 s, fallback fonts for complex scripts
 * 0.1–0.5 s each, font probing 3–5 s). The former 1.5–3 s timeouts cut such healthy runs and lost
 * their data; this one only ends calls that never settle.
 */
export const EVENT_LOOP_TIMEOUT_MS = 5000;

/** Resolves after `ms`, or as soon as `signal` aborts. Never rejects. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Settles with `promise`'s value, or with `fallback` after `ms` or on abort. A late rejection of
 * `promise` is swallowed so that it never surfaces as an unhandled rejection.
 */
export function within<T, F>(
  promise: Promise<T>,
  ms: number,
  fallback: F,
  signal?: AbortSignal,
): Promise<T | F> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      action();
    };
    const onAbort = () => finish(() => resolve(fallback));
    const timer = setTimeout(onAbort, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/** Runs `task` for every item concurrently and keeps each outcome, in input order. */
export async function settleAll<I, R>(
  items: readonly I[],
  task: (item: I) => Promise<R>,
): Promise<
  Array<{ readonly item: I; readonly value: R | null; readonly error: SignalError | null }>
> {
  const outcomes = await Promise.allSettled(items.map((item) => task(item)));
  return outcomes.map((outcome, index) => ({
    item: items[index] as I,
    value: outcome.status === 'fulfilled' ? outcome.value : null,
    error: outcome.status === 'rejected' ? errorOf(outcome.reason) : null,
  }));
}

/** `document.hidden` of the page (false where the scope has no document, as in a worker). */
export function pageHidden(global: object): boolean {
  return readProp(readProp(global, 'document'), 'hidden') === true;
}

/**
 * The error of a research measurement that does not run, or stops, in a hidden page: a sound
 * nobody notices, or GPU timings of a throttled tab, are worth nothing and may surprise.
 */
export function hiddenError(): Error {
  return Object.assign(new Error('the page is hidden'), { name: 'InvalidStateError' });
}
