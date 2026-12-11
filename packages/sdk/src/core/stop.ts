import type { FetchLike } from './plan.js';

/** A signal that aborts as soon as one of the two does. */
function either(a: AbortSignal, b: AbortSignal): AbortSignal {
  const any = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') return any.call(AbortSignal, [a, b]);
  const controller = new AbortController();
  for (const signal of [a, b]) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * `fetchFn` for a run that `stop` ends: from then on it sends nothing, and what is under way is
 * aborted. Without a signal it is `fetchFn` itself.
 */
export function fetchUntil(
  fetchFn: FetchLike | undefined,
  stop: AbortSignal | undefined,
): FetchLike | undefined {
  if (!fetchFn || !stop) return fetchFn;
  return async (input, init) => {
    // Not throwIfAborted(): every run comes through here, and Safari 15.0 to 15.3 lack it.
    if (stop.aborted) throw stop.reason ?? new DOMException('The run was stopped.', 'AbortError');
    return fetchFn(input, { ...init, signal: init?.signal ? either(stop, init.signal) : stop });
  };
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
export function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const stop = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Calls `stop` when `signal` aborts, at once when it has already. */
export function whenStopped(signal: AbortSignal | undefined, stop: () => void): void {
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
}
