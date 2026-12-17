/**
 * Workers, service workers and worklets a page started (`worker.start`). The observer does not run
 * in them, so they mark code that ran out of its view.
 */

import type { ObserverEvent } from './events.ts';

/** The API that records a service worker registration (see instrument/workers.ts). */
const SERVICE_API = 'ServiceWorkerContainer.register';

/**
 * How many a page started: the recorded starts and those counted beyond the observer's limits.
 * The observer records a repeated start of the same shared worker, service worker or worklet
 * once. `services: false` leaves out service worker registrations, for a browser that blocks
 * service workers (Radar), where no code of theirs ran. The counts are the page's to name, so
 * only own entries that are counts are read.
 */
export function startedWorkers(
  events: readonly Pick<ObserverEvent, 'kind' | 'api'>[],
  suppressed: unknown,
  options: { services?: boolean } = {},
): number {
  const services = options.services !== false;
  let started = 0;
  for (const event of events) {
    if (event.kind === 'worker.start' && (services || event.api !== SERVICE_API)) started += 1;
  }
  if (typeof suppressed === 'object' && suppressed !== null) {
    for (const key of Object.keys(suppressed)) {
      if (!key.startsWith('worker.start ')) continue;
      if (!services && key === `worker.start ${SERVICE_API}`) continue;
      const count: unknown = (suppressed as Record<string, unknown>)[key];
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) started += count;
    }
  }
  return started;
}
