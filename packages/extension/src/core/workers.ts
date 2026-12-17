/**
 * Workers, service workers and worklets a page started (`worker.start`). The observer does not run
 * in them, so they mark code that ran out of its view.
 */

import type { ObserverEvent } from './events.ts';

/**
 * How many a page started: the recorded starts and those counted beyond the observer's limits.
 * The counts are the page's to name, so only own entries that are counts are read.
 */
export function startedWorkers(
  events: readonly Pick<ObserverEvent, 'kind'>[],
  suppressed: unknown,
): number {
  let started = 0;
  for (const event of events) if (event.kind === 'worker.start') started += 1;
  if (typeof suppressed === 'object' && suppressed !== null) {
    for (const key of Object.keys(suppressed)) {
      if (!key.startsWith('worker.start ')) continue;
      const count: unknown = (suppressed as Record<string, unknown>)[key];
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) started += count;
    }
  }
  return started;
}
