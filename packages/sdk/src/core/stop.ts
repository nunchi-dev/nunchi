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
    stop.throwIfAborted();
    return fetchFn(input, { ...init, signal: init?.signal ? either(stop, init.signal) : stop });
  };
}
