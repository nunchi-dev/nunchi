/** A timer this late was held up by a blocked thread. Windows runs timers in steps of 16 ms. */
const LATE_MS = 20;
/** The extra time after a late timer. */
const EXTRA_TURN_MS = 50;

/**
 * Calls `expire` once `ms` are over, unless the returned function is called before. A thread that
 * was blocked past the limit runs its overdue timers before the messages and other tasks that
 * piled up meanwhile, so what the limit waits for may already be there. The event loop then gets
 * one short extra turn before the limit counts as missed (nunchi-dev/nunchi#59).
 */
export function timeLimit(ms: number, expire: () => void): () => void {
  const end = performance.now() + ms;
  let timer = setTimeout(() => {
    if (performance.now() - end < LATE_MS) expire();
    else timer = setTimeout(expire, EXTRA_TURN_MS);
  }, ms);
  return () => clearTimeout(timer);
}
