// The open tabs of a browser share the visit: its cookie is set by `POST /session` and cleared by
// `DELETE /v1/report`. Two of these at once leave a session behind that no cookie names, so only
// one tab makes one at a time.

const LOCK = 'nunchi-demo:session';

export interface TurnOptions<T> {
  /** How long to wait for the other tabs. */
  readonly waitMs: number;
  /** What to do when that was not long enough. */
  readonly late: () => Promise<T>;
  /** Ends the waiting, and the call with it, without a turn. */
  readonly signals?: readonly (AbortSignal | null | undefined)[];
}

/** The browser's Web Locks; null where it has none, or refuses them to the page. */
function lockManager(): LockManager | null {
  try {
    const { locks } = navigator;
    return typeof locks?.request === 'function' ? locks : null;
  } catch {
    return null;
  }
}

/**
 * Runs `work` while no other tab of this browser does, and tells it so. Where the browser has no
 * locks it runs at once, with `alone` false. Rejects with an AbortError when a signal ends the
 * waiting.
 */
export async function inTurn<T>(
  work: (alone: boolean) => Promise<T>,
  { waitMs, late, signals = [] }: TurnOptions<T>,
): Promise<T> {
  const locks = lockManager();
  const ended = () => signals.some((signal) => signal?.aborted);
  if (!locks) return work(false);
  const waiting = new AbortController();
  const giveUp = () => waiting.abort();
  const timer = setTimeout(giveUp, waitMs);
  for (const signal of signals) signal?.addEventListener('abort', giveUp, { once: true });
  let started = null as Promise<T> | null;
  let refused = false;
  try {
    if (ended()) giveUp();
    await locks.request(LOCK, { signal: waiting.signal }, async () => {
      // The last word before it: what ended the waiting may have come with the turn.
      if (ended()) return;
      clearTimeout(timer);
      started = work(true);
      await started;
    });
  } catch {
    // `work` failed, which is told below; the waiting ended; or the browser gives the page no lock.
    refused = !waiting.signal.aborted;
  } finally {
    clearTimeout(timer);
    for (const signal of signals) signal?.removeEventListener('abort', giveUp);
  }
  if (started) return started;
  if (ended()) throw new DOMException('The turn was given up.', 'AbortError');
  return refused ? work(false) : late();
}
