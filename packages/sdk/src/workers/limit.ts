import { whenStopped } from '../core/stop.js';
import { timeLimit } from '../core/time-limit.js';

/**
 * How long a context may take to load (`loadMs`) and then to collect (`ms`), and what ends it
 * before.
 */
export interface Limit {
  readonly loadMs: number;
  readonly ms: number;
  readonly stop: AbortSignal | undefined;
}

/**
 * Races `promise` against the context's limits: `loadMs` until `started` resolves (the context
 * has loaded and starts on the request), then `ms` from that moment. Download time therefore
 * never counts against the collection limit, and the whole stays bounded by their sum.
 */
export function timeout<T>(
  promise: Promise<T>,
  started: Promise<unknown>,
  { loadMs, ms, stop }: Limit,
  what: string,
  cleanup: () => void,
): Promise<T> {
  let inTime: () => void = () => undefined;
  let settled = false;
  const limit = new Promise<never>((_, reject) => {
    const fail = (message: string) =>
      reject(Object.assign(new Error(message), { name: 'TimeoutError' }));
    inTime = timeLimit(loadMs, () => fail(`${what} did not load in ${loadMs} ms`));
    started.then(
      () => {
        if (settled) return;
        inTime();
        inTime = timeLimit(ms, () => fail(`${what} exceeded ${ms} ms`));
      },
      () => undefined,
    );
    whenStopped(stop, () => reject(stop?.reason));
  });
  return Promise.race([promise, limit]).finally(() => {
    settled = true;
    inTime();
    cleanup();
  });
}
