import { readProp } from './read.js';
import { randomId } from './uuid.js';

// Cross-tab single flight (docs/specs/dedup.md, layer 2): one tab per session collects.
// - Web Locks: `nunchi:collect:<sid>` with ifAvailable; the others wait for the owner.
// - Fallback: a localStorage lease `nunchi:lock:<sid>` ({owner, expiresAt}).
// The owner announces completion on the BroadcastChannel `nunchi:<sid>` and leaves a short-lived
// marker `nunchi:done:<sid>`, so a tab that misses the broadcast still knows the run happened.
// Races are tolerated: layer 3 (payloadId) still deduplicates.

export const DEFAULT_LOCK_TTL_MS = 15_000;
const LEASE_SETTLE_MS = 50;
const LEASE_POLL_MS = 200;

export interface Completion {
  readonly payloadId: string | null;
  readonly mode: string;
  /** `Date.now()` when the owner finished. */
  readonly at: number;
  /**
   * The run reached the server (or had nothing to send). Only successful runs leave the storage
   * marker, so a tab that starts later retries a run whose payload went unacknowledged.
   */
  readonly ok: boolean;
}

export type FlightOutcome<T> =
  | { readonly role: 'owner'; readonly value: T }
  | { readonly role: 'follower'; readonly completion: Completion | null };

export interface Lease {
  /** Lets the owner adopt the plan's `lockTtlMs` once it is known. */
  setTtl(ms: number): void;
}

export type FlightTask<T> = (lease: Lease) => Promise<{ value: T; completion: Completion }>;

export interface SingleFlightOptions {
  /** Global scope providing navigator.locks, localStorage and BroadcastChannel. */
  readonly scope?: object;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal },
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
  const storage = completion.ok ? storageOf(scope) : null;
  if (storage) {
    try {
      // Drop stale markers of other sessions so they never accumulate.
      for (let i = storage.length - 1; i >= 0; i--) {
        const key = storage.key(i);
        if (!key?.startsWith('nunchi:done:') || key === doneKey(sid)) continue;
        const old = parseCompletion(storage.getItem(key));
        if (!old || completion.at - old.at > ttlMs) storage.removeItem(key);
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

/** Resolves when another tab announces completion for `sid` (broadcast or storage event). */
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
        if (data?.type === 'nunchi:done' && data.completion) resolve(data.completion);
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
 * completion; when the owner disappears without completing, a follower takes over.
 */
export async function singleFlight<T>(
  sid: string,
  task: FlightTask<T>,
  options: SingleFlightOptions = {},
): Promise<FlightOutcome<T>> {
  const scope = options.scope ?? globalThis;
  const now = options.now ?? Date.now;
  let ttl = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const listener = listenForCompletion(scope, sid);

  const runOwned = async (lease: Lease): Promise<FlightOutcome<T>> => {
    const { value, completion } = await task(lease);
    publishCompletion(scope, sid, completion, ttl);
    return { role: 'owner', value };
  };
  const lease: Lease = {
    setTtl(ms) {
      if (Number.isFinite(ms) && ms >= 100) ttl = ms;
    },
  };

  try {
    const locks = locksOf(scope);
    if (locks) return await viaWebLocks(locks);
    const storage = storageOf(scope);
    if (storage) return await viaLease(storage);
    return await runOwned(lease); // no coordination available: layer 3 still deduplicates
  } finally {
    listener.close();
  }

  async function viaWebLocks(locks: LockManagerLike): Promise<FlightOutcome<T>> {
    const NOT_ACQUIRED = Symbol('not acquired');
    const first = await locks.request(lockName(sid), { ifAvailable: true }, async (lock) => {
      if (!lock) return NOT_ACQUIRED;
      const recent = recentCompletion(scope, sid, ttl, now);
      if (recent) return { role: 'follower', completion: recent } as FlightOutcome<T>;
      return runOwned(lease);
    });
    if (first !== NOT_ACQUIRED) return first as FlightOutcome<T>;

    // Another tab is collecting: wait for its completion, or for the lock to come free.
    return new Promise<FlightOutcome<T>>((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      const settle = (outcome: FlightOutcome<T>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        controller.abort();
        resolve(outcome);
      };
      listener.promise.then((completion) => settle({ role: 'follower', completion }));
      const timer = setTimeout(() => {
        if (settled) return;
        // The owner holds the lock far beyond its TTL: take it over.
        settled = true;
        controller.abort();
        locks
          .request(lockName(sid), { steal: true }, () => runOwned(lease))
          .then((outcome) => resolve(outcome as FlightOutcome<T>), reject);
      }, ttl);
      locks
        .request(lockName(sid), { signal: controller.signal }, async () => {
          if (settled) return;
          const recent = recentCompletion(scope, sid, ttl, now);
          if (recent) {
            settle({ role: 'follower', completion: recent });
            return;
          }
          // The owner released the lock without completing (closed or crashed): collect here.
          settled = true;
          clearTimeout(timer);
          try {
            resolve(await runOwned(lease));
          } catch (error) {
            reject(error);
          }
        })
        .catch(() => undefined); // AbortError once a completion or the takeover settled us
    });
  }

  async function viaLease(storage: StorageLike): Promise<FlightOutcome<T>> {
    const me = randomId(scope);
    const key = leaseKey(sid);
    const read = (): { owner: string; expiresAt: number } | null => {
      try {
        const value = JSON.parse(storage.getItem(key) ?? 'null') as {
          owner?: unknown;
          expiresAt?: unknown;
        } | null;
        return typeof value?.owner === 'string' && typeof value.expiresAt === 'number'
          ? { owner: value.owner, expiresAt: value.expiresAt }
          : null;
      } catch {
        return null;
      }
    };
    const write = (): boolean => {
      try {
        storage.setItem(key, JSON.stringify({ owner: me, expiresAt: now() + ttl }));
        return true;
      } catch {
        return false;
      }
    };
    const remove = () => {
      try {
        if (read()?.owner === me) storage.removeItem(key);
      } catch {
        // The lease expires on its own.
      }
    };
    const giveUpAt = now() + 4 * ttl;

    while (true) {
      const current = read();
      if (!current || current.expiresAt <= now() || current.owner === me) {
        if (!write()) return runOwned(lease); // storage turned read-only: no coordination
        await sleep(LEASE_SETTLE_MS); // a concurrent writer overwrites us within this window
        if (read()?.owner === me) {
          const recent = recentCompletion(scope, sid, ttl, now);
          if (recent) {
            remove();
            return { role: 'follower', completion: recent };
          }
          const renew = setInterval(write, Math.max(100, ttl / 3));
          try {
            return await runOwned(lease);
          } finally {
            clearInterval(renew);
            remove();
          }
        }
      }
      if (now() > giveUpAt) return runOwned(lease);
      const outcome = await Promise.race([
        listener.promise.then((completion) => ({ completion })),
        sleep(LEASE_POLL_MS).then(() => null),
      ]);
      if (outcome) return { role: 'follower', completion: outcome.completion };
    }
  }
}
