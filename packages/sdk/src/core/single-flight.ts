import { readProp } from './read.js';
import { randomId } from './uuid.js';

// Cross-tab single flight (docs/specs/dedup.md, layer 2): one tab per session collects.
// - Web Locks: `nunchi:collect:<sid>` with ifAvailable; the others wait for the owner.
// - Fallback: a localStorage lease `nunchi:lock:<sid>` ({owner, expiresAt}).
// The owner announces completion on the BroadcastChannel `nunchi:<sid>` and leaves a short-lived
// marker `nunchi:done:<sid>`, so a tab that misses the broadcast still knows the run happened. Only
// a run that succeeded is announced: a tab waiting for a run that failed collects itself, with its
// own nonce.
// On both paths the owner renews the lease while it runs. The lease is its heartbeat: a waiting
// tab takes the lock over only once the lease has run out, from an owner that stopped making
// progress (frozen or hung), and the owner it took over from still reports its own run.
// Races are tolerated: layer 3 (payloadId) still deduplicates.

export const DEFAULT_LOCK_TTL_MS = 15_000;
/** `lockTtlMs` maximum in schemas/collection-plan.schema.json; it also bounds timer delays. */
const MAX_LOCK_TTL_MS = 600_000;
const LEASE_SETTLE_MS = 50;
const LEASE_POLL_MS = 200;
/**
 * How long a tab that was granted the lock after waiting waits for the owner's completion before
 * it collects itself. The owner publishes the completion before it releases the lock, but where
 * tabs run in separate processes (WebKit) the storage write and the broadcast can arrive after
 * the lock. An owner that closed or crashed sends none, so this only delays that case.
 */
const COMPLETION_GRACE_MS = 500;

export interface Completion {
  readonly payloadId: string | null;
  readonly mode: string;
  /** `Date.now()` when the owner finished. */
  readonly at: number;
  /**
   * The run reached the server (or had nothing to send). Only successful runs leave the storage
   * marker and are broadcast, so a tab that waits or starts later collects itself after a run that
   * went unacknowledged or had no nonce left.
   */
  readonly ok: boolean;
}

export type FlightOutcome<T> =
  | { readonly role: 'owner'; readonly value: T }
  | { readonly role: 'follower'; readonly completion: Completion | null };

export interface Lease {
  /** Lets the owner adopt the plan's `lockTtlMs` once it is known; its lease then promises it. */
  setTtl(ms: number): void;
}

export type FlightTask<T> = (lease: Lease) => Promise<{ value: T; completion: Completion }>;

export interface SingleFlightOptions {
  /** Global scope providing navigator.locks, localStorage and BroadcastChannel. */
  readonly scope?: object;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

interface LockRequestOptions {
  readonly ifAvailable?: boolean;
  readonly steal?: boolean;
  readonly signal?: AbortSignal;
}

interface LockManagerLike {
  request(
    name: string,
    options: LockRequestOptions,
    callback: (lock: unknown) => Promise<unknown>,
  ): Promise<unknown>;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length: number;
  key(index: number): string | null;
}

const lockName = (sid: string) => `nunchi:collect:${sid}`;
const leaseKey = (sid: string) => `nunchi:lock:${sid}`;
const doneKey = (sid: string) => `nunchi:done:${sid}`;
const channelName = (sid: string) => `nunchi:${sid}`;

function storageOf(scope: object): StorageLike | null {
  try {
    const storage = readProp(scope, 'localStorage') as StorageLike | undefined;
    if (!storage) return null;
    const probe = 'nunchi:probe';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return storage;
  } catch {
    return null; // blocked storage (cookies disabled, sandboxed frame, private mode)
  }
}

function locksOf(scope: object): LockManagerLike | null {
  const locks = readProp(readProp(scope, 'navigator'), 'locks') as LockManagerLike | undefined;
  return typeof locks?.request === 'function' ? locks : null;
}

interface LeaseRecord {
  readonly owner: string;
  /** `Date.now()` until which the owner counts as alive. */
  readonly expiresAt: number;
}

function parseLease(text: string | null): LeaseRecord | null {
  try {
    const value = JSON.parse(text ?? 'null') as { owner?: unknown; expiresAt?: unknown } | null;
    return typeof value?.owner === 'string' && typeof value.expiresAt === 'number'
      ? { owner: value.owner, expiresAt: value.expiresAt }
      : null;
  } catch {
    return null;
  }
}

function readLease(storage: StorageLike, sid: string): LeaseRecord | null {
  try {
    return parseLease(storage.getItem(leaseKey(sid)));
  } catch {
    return null;
  }
}

/**
 * What the lease still promises, in ms: 0 once it ran out, and also when it promises more than an
 * owner can (`MAX_LOCK_TTL_MS`). Such a lease was not written by an SDK and would otherwise hold
 * the lock forever.
 */
function leaseLeft(lease: LeaseRecord | null, now: number): number {
  const left = lease ? lease.expiresAt - now : 0;
  return left > 0 && left <= MAX_LOCK_TTL_MS ? left : 0;
}

function writeLease(storage: StorageLike, sid: string, lease: LeaseRecord): boolean {
  try {
    storage.setItem(leaseKey(sid), JSON.stringify(lease));
    return true;
  } catch {
    return false;
  }
}

function removeLease(storage: StorageLike, sid: string, owner: string): void {
  try {
    if (readLease(storage, sid)?.owner === owner) storage.removeItem(leaseKey(sid));
  } catch {
    // The lease expires on its own.
  }
}

function parseCompletion(text: string | null): Completion | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as Completion;
    return typeof value?.at === 'number' && typeof value.mode === 'string' && value.ok === true
      ? value
      : null;
  } catch {
    return null;
  }
}

/** The owner's completion marker, when it is younger than `ttlMs`. */
export function recentCompletion(
  scope: object,
  sid: string,
  ttlMs: number,
  now: () => number = Date.now,
): Completion | null {
  const storage = storageOf(scope);
  if (!storage) return null;
  try {
    const completion = parseCompletion(storage.getItem(doneKey(sid)));
    return completion && now() - completion.at <= ttlMs ? completion : null;
  } catch {
    return null;
  }
}

function publishCompletion(scope: object, sid: string, completion: Completion, ttlMs: number) {
  // A failed run is not announced: the tabs waiting for it take the lock when it comes free and
  // collect themselves.
  if (!completion.ok) return;
  const storage = storageOf(scope);
  if (storage) {
    try {
      // Drop stale markers of other sessions so they never accumulate, and the expired leases
      // of owners that went away mid-run (navigation, closed tab) without removing theirs.
      for (let i = storage.length - 1; i >= 0; i--) {
        const key = storage.key(i);
        if (!key || key === doneKey(sid) || key === leaseKey(sid)) continue;
        if (key.startsWith('nunchi:done:')) {
          const old = parseCompletion(storage.getItem(key));
          if (!old || completion.at - old.at > ttlMs) storage.removeItem(key);
        } else if (key.startsWith('nunchi:lock:')) {
          const lease = parseLease(storage.getItem(key));
          if (!lease || lease.expiresAt < completion.at) storage.removeItem(key);
        }
      }
      storage.setItem(doneKey(sid), JSON.stringify(completion));
    } catch {
      // Quota or blocked storage: the broadcast below still reaches open tabs.
    }
  }
  const Channel = readProp(scope, 'BroadcastChannel') as typeof BroadcastChannel | undefined;
  if (typeof Channel === 'function') {
    try {
      const channel = new Channel(channelName(sid));
      channel.postMessage({ type: 'nunchi:done', completion });
      channel.close();
    } catch {
      // Ignore: the storage marker covers browsers without BroadcastChannel.
    }
  }
}

/**
 * Resolves when another tab announces a successful completion for `sid` (broadcast or storage
 * event). A failed completion, which an SDK of another version may still broadcast, is ignored.
 */
function listenForCompletion(scope: object, sid: string) {
  let resolve: (completion: Completion) => void = () => undefined;
  const promise = new Promise<Completion>((r) => {
    resolve = r;
  });
  const cleanups: Array<() => void> = [];
  const Channel = readProp(scope, 'BroadcastChannel') as typeof BroadcastChannel | undefined;
  if (typeof Channel === 'function') {
    try {
      const channel = new Channel(channelName(sid));
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: string; completion?: Completion } | null;
        if (data?.type === 'nunchi:done' && data.completion?.ok === true) resolve(data.completion);
      };
      cleanups.push(() => channel.close());
    } catch {
      // Fall through to storage events.
    }
  }
  const addListener = readProp(scope, 'addEventListener');
  const removeListener = readProp(scope, 'removeEventListener');
  if (typeof addListener === 'function' && typeof removeListener === 'function') {
    const onStorage = (event: Event) => {
      const storageEvent = event as StorageEvent;
      if (storageEvent.key !== doneKey(sid)) return;
      const completion = parseCompletion(storageEvent.newValue);
      if (completion) resolve(completion);
    };
    (addListener as typeof addEventListener).call(scope, 'storage', onStorage);
    cleanups.push(() =>
      (removeListener as typeof removeEventListener).call(scope, 'storage', onStorage),
    );
  }
  return {
    promise,
    close() {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `task` in at most one tab per `sid`. Other tabs resolve as followers with the owner's
 * completion; when the owner disappears without completing, or stops renewing its lease, a
 * follower takes over. An owner whose lock is taken over still resolves with its own run.
 */
export async function singleFlight<T>(
  sid: string,
  task: FlightTask<T>,
  options: SingleFlightOptions = {},
): Promise<FlightOutcome<T>> {
  const scope = options.scope ?? globalThis;
  const now = options.now ?? Date.now;
  const storage = storageOf(scope);
  const me = randomId(scope);
  let ttl = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const listener = listenForCompletion(scope, sid);

  let renewal: ReturnType<typeof setInterval> | undefined;
  const renew = () => {
    if (storage) writeLease(storage, sid, { owner: me, expiresAt: now() + ttl });
  };
  const startHeartbeat = () => {
    if (!storage) return;
    clearInterval(renewal);
    renew();
    renewal = setInterval(renew, ttl / 3);
  };
  const stopHeartbeat = () => {
    clearInterval(renewal);
    renewal = undefined;
    if (storage) removeLease(storage, sid, me);
  };
  const lease: Lease = {
    setTtl(ms) {
      if (!Number.isFinite(ms) || ms < 100) return;
      ttl = Math.min(ms, MAX_LOCK_TTL_MS);
      // Waiting tabs learn the plan's TTL only from the lease, and a TTL shorter than the old
      // renewal period would let the lease lapse between renewals.
      if (renewal !== undefined) startHeartbeat();
    },
  };

  const runOwned = async (): Promise<FlightOutcome<T>> => {
    startHeartbeat();
    try {
      const { value, completion } = await task(lease);
      publishCompletion(scope, sid, completion, ttl);
      return { role: 'owner', value };
    } finally {
      // After the completion is out: a waiting tab always finds the lease or the completion.
      stopHeartbeat();
    }
  };

  try {
    const locks = locksOf(scope);
    return await (locks ? viaWebLocks(locks) : withoutLocks());
  } finally {
    listener.close();
  }

  /** The localStorage lease, or no coordination at all: layer 3 still deduplicates. */
  function withoutLocks(): Promise<FlightOutcome<T>> {
    return storage ? viaLease(storage) : runOwned();
  }

  /**
   * Requests the lock and runs `body` once it is granted. A tab that steals the lock rejects the
   * request with AbortError, but `body` goes on (and the run in it still sends), so its result
   * stays this tab's outcome.
   */
  async function hold<R>(
    locks: LockManagerLike,
    options: LockRequestOptions,
    body: (lock: unknown) => Promise<R>,
  ): Promise<R> {
    let running: Promise<R> | undefined;
    try {
      return (await locks.request(lockName(sid), options, (lock) => {
        running = body(lock);
        return running;
      })) as R;
    } catch (error) {
      if (running) return running;
      throw error;
    }
  }

  async function viaWebLocks(locks: LockManagerLike): Promise<FlightOutcome<T>> {
    // Holding the lock, collect unless another tab's run completed just before.
    const collectHere = async (): Promise<FlightOutcome<T>> => {
      const recent = recentCompletion(scope, sid, ttl, now);
      return recent ? { role: 'follower', completion: recent } : runOwned();
    };
    let answered = false;
    try {
      const first = await hold(locks, { ifAvailable: true }, async (lock) => {
        answered = true;
        return lock ? collectHere() : null;
      });
      if (first) return first;
    } catch (error) {
      // With site data blocked, browsers still expose Web Locks but refuse every request
      // (SecurityError; review sdk-core-r5-1). An error of the run itself is not a refusal.
      if (answered) throw error;
      return withoutLocks();
    }

    // Another tab is collecting: wait for its completion, or for the lock to come free.
    return new Promise<FlightOutcome<T>>((resolve, reject) => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waiting = true;
      const stopWaiting = (): boolean => {
        if (!waiting) return false;
        waiting = false;
        clearTimeout(timer);
        return true;
      };
      listener.promise.then((completion) => {
        if (!stopWaiting()) return;
        controller.abort();
        resolve({ role: 'follower', completion });
      });
      let leaseSeen = storage !== null && readLease(storage, sid) !== null;
      const takeOver = () => {
        if (!waiting || !storage) return;
        // The owner renews its lease while it makes progress, with the plan's TTL once it has
        // one, which this tab does not know: wait for the lease to run out before breaking in.
        // An owner that could not write one (a full localStorage; review sdk-core-r5-3) is not a
        // dead owner: without a lease to run out, only the Web Lock tells that it went away.
        const lease = readLease(storage, sid);
        leaseSeen ||= lease !== null;
        const left = leaseLeft(lease, now());
        if (left > 0 || !leaseSeen) {
          timer = setTimeout(takeOver, left > 0 ? left : ttl);
          return;
        }
        stopWaiting();
        controller.abort();
        hold(locks, { steal: true }, collectHere).then(resolve, reject);
      };
      // Without storage no lease tells whether the owner still makes progress, so this tab does
      // not break in on a timer: the Web Lock comes free when the owner's page goes away
      // (review sdk-core-r4-2).
      if (storage) timer = setTimeout(takeOver, ttl);
      locks
        .request(lockName(sid), { signal: controller.signal }, async () => {
          // The owner released the lock: it completed, or it closed or crashed without completing.
          if (!stopWaiting()) return;
          try {
            const late = recentCompletion(scope, sid, ttl, now)
              ? null
              : await Promise.race([listener.promise, sleep(COMPLETION_GRACE_MS).then(() => null)]);
            resolve(late ? { role: 'follower', completion: late } : await collectHere());
          } catch (error) {
            reject(error);
          }
        })
        // AbortError once we stopped waiting, or when a later tab steals the lock from the run
        // in the callback, which goes on and settles us itself. Still waiting, the request was
        // refused, and nothing would wake this tab.
        .catch(() => {
          if (stopWaiting()) withoutLocks().then(resolve, reject);
        });
    });
  }

  async function viaLease(storage: StorageLike): Promise<FlightOutcome<T>> {
    // As on the Web Locks path, the lease decides: an owner that makes progress renews it however
    // long its run takes (an upload on a slow link can take minutes), and one that stopped lets it
    // run out.
    while (true) {
      const current = readLease(storage, sid);
      if (!current || leaseLeft(current, now()) === 0 || current.owner === me) {
        if (!writeLease(storage, sid, { owner: me, expiresAt: now() + ttl })) {
          return runOwned(); // storage turned read-only: no coordination
        }
        await sleep(LEASE_SETTLE_MS); // a concurrent writer overwrites us within this window
        if (readLease(storage, sid)?.owner === me) {
          const recent = recentCompletion(scope, sid, ttl, now);
          if (recent) {
            removeLease(storage, sid, me);
            return { role: 'follower', completion: recent };
          }
          return runOwned();
        }
      }
      const outcome = await Promise.race([
        listener.promise.then((completion) => ({ completion })),
        sleep(LEASE_POLL_MS).then(() => null),
      ]);
      if (outcome) return { role: 'follower', completion: outcome.completion };
    }
  }
}
