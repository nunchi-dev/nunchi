/**
 * Workers, service workers and worklets a page started (`worker.start`). The observer does not run
 * in them, so they mark code that ran out of its view.
 */

import type { ObserverEvent } from './events.ts';

/** The API that records a service worker registration (see instrument/workers.ts). */
const SERVICE_API = 'ServiceWorkerContainer.register';
/** Characters of a worker's URL the observer keeps; one this long may have been cut. */
const URL_LIMIT = 2048;

/**
 * What makes two starts the same worker: a shared worker's script and name, or a service worker's
 * script and scope. Undefined when the event does not say (a start that counts each time).
 */
function workerKey(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { type, url, name, nameCut, scope } = data as Record<string, unknown>;
  // A cut name or URL may stand for several workers: such a start counts each time.
  if (typeof url !== 'string' || url.length >= URL_LIMIT || nameCut === true) return undefined;
  if (type === 'shared' && typeof name === 'string') return `shared ${url} ${name}`;
  if (type === 'service' && typeof scope === 'string') return `service ${url} ${scope}`;
  return undefined;
}

/**
 * How many a page started: the recorded starts and those counted beyond the observer's limits.
 * The observer records a repeated start of the same shared worker, service worker or worklet
 * once in each copy of itself; a frame that runs its own copy records it again, so starts of the
 * same shared or service worker count once across the page's documents. `services: false`
 * leaves out service worker registrations, for a browser that blocks service workers (Radar),
 * where no code of theirs ran. The counts are the page's to name, so
 * only own entries that are counts are read.
 */
export function startedWorkers(
  events: readonly (Pick<ObserverEvent, 'kind' | 'api'> & { data?: unknown })[],
  suppressed: unknown,
  options: { services?: boolean } = {},
): number {
  const services = options.services !== false;
  let started = 0;
  const seen = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'worker.start' || (!services && event.api === SERVICE_API)) continue;
    const key = workerKey(event.data);
    if (key !== undefined) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    started += 1;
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
