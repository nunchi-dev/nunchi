import { describe, expect, it, vi } from 'vitest';
import { recentCompletion, singleFlight } from '../../src/core/single-flight.js';

/**
 * Minimal Web Locks: exclusive locks, ifAvailable, steal and abortable queued requests. As the
 * spec requires, a steal releases the held lock and rejects the holder's request with AbortError,
 * while the holder's callback keeps running.
 */
class FakeLocks {
  /** Lock name → breaks the current holder's request. */
  #held = new Map<string, (error: Error) => void>();
  #queue = new Map<string, Array<() => void>>();

  async request(
    name: string,
    options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<unknown>,
  ): Promise<unknown> {
    if (options.steal) {
      this.#held.get(name)?.(
        new DOMException('Lock broken by another request with the steal option.', 'AbortError'),
      );
    } else if (this.#held.has(name)) {
      if (options.ifAvailable) return callback(null);
      await new Promise<void>((resolve, reject) => {
        const queue = this.#queue.get(name) ?? [];
        queue.push(resolve);
        this.#queue.set(name, queue);
        options.signal?.addEventListener('abort', () => {
          const index = queue.indexOf(resolve);
          if (index >= 0) queue.splice(index, 1);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    return new Promise((resolve, reject) => {
      const breakLock = (error: Error) => {
        this.#held.delete(name);
        reject(error);
      };
      this.#held.set(name, breakLock);
      Promise.resolve()
        .then(() => callback({ name }))
        .then(resolve, reject)
        .finally(() => {
          if (this.#held.get(name) !== breakLock) return; // stolen: the lock is not ours to free
          this.#held.delete(name);
          this.#queue.get(name)?.shift()?.();
        });
    });
  }
}

class MemoryStorage {
  readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

/** Two tabs of one origin: shared locks, storage and broadcast channels. */
function origin(withLocks: boolean) {
  const locks = new FakeLocks();
  const storage = new MemoryStorage();
  const channels = new Set<{ name: string; onmessage: ((e: MessageEvent) => void) | null }>();
  class Channel {
    onmessage: ((e: MessageEvent) => void) | null = null;
    constructor(readonly name: string) {
      channels.add(this);
    }
    postMessage(data: unknown) {
      for (const other of channels) {
        if (other !== this && other.name === this.name) other.onmessage?.({ data } as MessageEvent);
      }
    }
    close() {
      channels.delete(this);
    }
  }
  const tab = () => ({
    navigator: withLocks ? { locks } : {},
    localStorage: storage,
    BroadcastChannel: Channel,
  });
  return { tab, storage, locks };
}

const LOCK = 'nunchi:collect:sid';
const LEASE = 'nunchi:lock:sid';

function leaseOf(storage: MemoryStorage): { owner: string; expiresAt: number } | null {
  return JSON.parse(storage.getItem(LEASE) ?? 'null');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function task(log: string[], name: string, ms: number, ok = true) {
  return async () => {
    log.push(`${name}:start`);
    await sleep(ms);
    log.push(`${name}:end`);
    return {
      value: name,
      completion: { payloadId: `${name}-payload`, mode: 'full', at: Date.now(), ok },
    };
  };
}

describe('singleFlight', () => {
  for (const withLocks of [true, false]) {
    const label = withLocks ? 'Web Locks' : 'localStorage lease';

    it(`lets one of two concurrent tabs collect (${label})`, async () => {
      const { tab } = origin(withLocks);
      const log: string[] = [];
      const [a, b] = await Promise.all([
        singleFlight('sid', task(log, 'a', 80), { scope: tab() }),
        singleFlight('sid', task(log, 'b', 80), { scope: tab() }),
      ]);
      const roles = [a.role, b.role].sort();
      expect(roles).toEqual(['follower', 'owner']);
      expect(log.filter((entry) => entry.endsWith(':start'))).toHaveLength(1);
      const follower = a.role === 'follower' ? a : b;
      expect(follower.role === 'follower' && follower.completion?.payloadId).toMatch(/-payload$/);
    });

    it(`treats a tab that starts right after completion as a follower (${label})`, async () => {
      const { tab } = origin(withLocks);
      const log: string[] = [];
      const first = await singleFlight('sid', task(log, 'a', 5), { scope: tab() });
      const second = await singleFlight('sid', task(log, 'b', 5), { scope: tab() });
      expect(first.role).toBe('owner');
      expect(second.role).toBe('follower');
      expect(log).toEqual(['a:start', 'a:end']);
    });

    it(`collects again once the completion marker expired (${label})`, async () => {
      const { tab } = origin(withLocks);
      const log: string[] = [];
      await singleFlight('sid', task(log, 'a', 1), { scope: tab(), ttlMs: 100 });
      await sleep(150);
      const later = await singleFlight('sid', task(log, 'b', 1), { scope: tab(), ttlMs: 100 });
      expect(later.role).toBe('owner');
    });

    it(`lets a tab that waited for a failed run collect itself (${label})`, async () => {
      const { tab, storage } = origin(withLocks);
      const log: string[] = [];
      // The owner's run fails (its payload went unacknowledged, or no nonce was left for it) while
      // the second tab waits for it; the second tab has a nonce of its own.
      const first = singleFlight('sid', task(log, 'a', 80, false), { scope: tab() });
      await sleep(20);
      const second = singleFlight('sid', task(log, 'b', 5), { scope: tab() });

      await expect(first).resolves.toEqual({ role: 'owner', value: 'a' });
      await expect(second).resolves.toEqual({ role: 'owner', value: 'b' });
      expect(log).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
      expect(JSON.parse(storage.getItem('nunchi:done:sid') ?? 'null')).toMatchObject({
        payloadId: 'b-payload',
        ok: true,
      });
    });
  }

  it('lets a later tab retry when the payload of the owner went unacknowledged', async () => {
    const { tab } = origin(true);
    const log: string[] = [];
    await singleFlight('sid', task(log, 'a', 1, false), { scope: tab() });
    const later = await singleFlight('sid', task(log, 'b', 1), { scope: tab() });
    expect(later.role).toBe('owner');
  });

  it('ignores a failed completion that another tab broadcasts while it waits', async () => {
    const { tab } = origin(true);
    const log: string[] = [];
    const first = singleFlight('sid', task(log, 'a', 120), { scope: tab() });
    await sleep(20);
    const second = singleFlight('sid', task(log, 'b', 5), { scope: tab() });
    await sleep(20);
    // An SDK of an earlier version announces the failed run of a third tab.
    const channel = new (tab().BroadcastChannel)('nunchi:sid');
    channel.postMessage({
      type: 'nunchi:done',
      completion: { payloadId: null, mode: 'full', at: Date.now(), ok: false },
    });
    channel.close();

    await expect(second).resolves.toMatchObject({
      role: 'follower',
      completion: { payloadId: 'a-payload', ok: true },
    });
    await expect(first).resolves.toEqual({ role: 'owner', value: 'a' });
    expect(log).toEqual(['a:start', 'a:end']);
  });

  it('keeps sessions independent', async () => {
    const { tab } = origin(true);
    const log: string[] = [];
    const [a, b] = await Promise.all([
      singleFlight('sid-1', task(log, 'a', 20), { scope: tab() }),
      singleFlight('sid-2', task(log, 'b', 20), { scope: tab() }),
    ]);
    expect([a.role, b.role]).toEqual(['owner', 'owner']);
  });

  it('runs uncoordinated when neither locks nor storage are available', async () => {
    const outcome = await singleFlight('sid', task([], 'a', 1), { scope: {} });
    expect(outcome.role).toBe('owner');
  });

  // Review finding sdk-core-r5-1: with site data blocked, Chromium and Firefox still have
  // navigator.locks, but every request rejects, and the whole collection failed with it.
  describe('when the browser refuses Web Locks', () => {
    const refused = {
      request: () => Promise.reject(new DOMException('request() is not allowed', 'SecurityError')),
    };

    it('runs uncoordinated without storage', async () => {
      const scope = {
        navigator: { locks: refused },
        get localStorage(): never {
          throw new DOMException('denied', 'SecurityError');
        },
      };
      const outcome = await singleFlight('sid', task([], 'a', 1), { scope });
      expect(outcome).toEqual({ role: 'owner', value: 'a' });
    });

    it('falls back to the localStorage lease', async () => {
      const { tab } = origin(false);
      const scope = () => ({ ...tab(), navigator: { locks: refused } });
      const log: string[] = [];
      const outcomes = await Promise.all([
        singleFlight('sid', task(log, 'a', 30), { scope: scope() }),
        singleFlight('sid', task(log, 'b', 30), { scope: scope() }),
      ]);
      expect(outcomes.map((o) => o.role).sort()).toEqual(['follower', 'owner']);
      expect(log).toHaveLength(2);
    });

    it('also when only the request that waits for the lock is refused', async () => {
      const { tab, locks } = origin(true);
      const log: string[] = [];
      const owner = singleFlight('sid', task(log, 'a', 60), { scope: tab() });
      await vi.waitFor(() => expect(log).toEqual(['a:start']));
      const picky: Pick<FakeLocks, 'request'> = {
        request: (name, options, callback) =>
          options.signal ? refused.request() : locks.request(name, options, callback),
      };
      const scope = { ...tab(), navigator: { locks: picky } };
      const other = await singleFlight('sid', task(log, 'b', 5), { scope });
      expect(other.role).toBe('follower');
      await owner;
      expect(log).toEqual(['a:start', 'a:end']);
    });

    it('but reports an error of the run itself', async () => {
      const { tab } = origin(true);
      const failing = async () => {
        throw new Error('the run failed');
      };
      await expect(singleFlight('sid', failing, { scope: tab() })).rejects.toThrow(
        'the run failed',
      );
    });
  });

  it('exposes the recent completion marker', async () => {
    const { tab } = origin(true);
    const scope = tab();
    await singleFlight('sid', task([], 'a', 1), { scope });
    expect(recentCompletion(scope, 'sid', 10_000)?.payloadId).toBe('a-payload');
    expect(recentCompletion(scope, 'other', 10_000)).toBeNull();
  });

  it('removes its lease when done, and expired leases other sessions left behind', async () => {
    const { tab, storage } = origin(true);
    const lease = (expiresAt: number) => JSON.stringify({ owner: 'other-tab', expiresAt });
    storage.setItem('nunchi:lock:gone', lease(Date.now() - 1));
    storage.setItem('nunchi:lock:live', lease(Date.now() + 60_000));
    await singleFlight('sid', task([], 'a', 1), { scope: tab() });
    expect(storage.getItem(LEASE)).toBeNull();
    expect(storage.getItem('nunchi:lock:gone')).toBeNull();
    expect(storage.getItem('nunchi:lock:live')).not.toBeNull();
  });
});

describe('singleFlight takeover (Web Locks)', () => {
  it('does not take over while the owner renews its lease with the plan TTL', async () => {
    const { tab, storage } = origin(true);
    const log: string[] = [];
    const run = task(log, 'a', 400);
    // The owner adopts a plan TTL ten times the waiting tab's own and runs past the latter.
    const owner = singleFlight(
      'sid',
      (lease) => {
        lease.setTtl(1000);
        return run();
      },
      { scope: tab(), ttlMs: 100 },
    );
    await vi.waitFor(() =>
      expect((leaseOf(storage)?.expiresAt ?? 0) - Date.now()).toBeGreaterThan(500),
    );
    const follower = await singleFlight('sid', task(log, 'b', 5), { scope: tab(), ttlMs: 100 });

    expect(follower).toMatchObject({ role: 'follower', completion: { payloadId: 'a-payload' } });
    await expect(owner).resolves.toEqual({ role: 'owner', value: 'a' });
    expect(log).toEqual(['a:start', 'a:end']);
    expect(leaseOf(storage)).toBeNull();
  });

  it('takes the lock over once the owner stops renewing its lease', async () => {
    const { tab, storage, locks } = origin(true);
    // A tab that holds the lock and renews its lease, then freezes: its callback never settles
    // and the renewals stop.
    const frozen = locks
      .request(LOCK, {}, () => new Promise(() => undefined))
      .catch((error: unknown) => error);
    const renew = () =>
      storage.setItem(LEASE, JSON.stringify({ owner: 'frozen', expiresAt: Date.now() + 200 }));
    renew();
    const renewal = setInterval(renew, 20);
    setTimeout(() => clearInterval(renewal), 300);

    const started = Date.now();
    const log: string[] = [];
    const outcome = await singleFlight('sid', task(log, 'b', 5), { scope: tab(), ttlMs: 100 });

    expect(outcome).toEqual({ role: 'owner', value: 'b' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(log).toEqual(['b:start', 'b:end']);
    expect(await frozen).toMatchObject({ name: 'AbortError' });
  });

  it('does not wait for a lease that promises more than any owner can', async () => {
    const { tab, storage, locks } = origin(true);
    const frozen = locks
      .request(LOCK, {}, () => new Promise(() => undefined))
      .catch((error: unknown) => error);
    storage.setItem(LEASE, JSON.stringify({ owner: 'broken', expiresAt: Date.now() + 3_600_000 }));
    const outcome = await singleFlight('sid', task([], 'b', 5), { scope: tab(), ttlMs: 100 });

    expect(outcome).toEqual({ role: 'owner', value: 'b' });
    expect(await frozen).toMatchObject({ name: 'AbortError' });
  });

  it('returns the owner its own result when another tab steals the lock', async () => {
    const { tab, locks } = origin(true);
    const log: string[] = [];
    const owner = singleFlight('sid', task(log, 'a', 150), { scope: tab() });
    await sleep(30);
    // What a waiting tab does once the lease ran out: the steal rejects the owner's request.
    await expect(locks.request(LOCK, { steal: true }, async () => 'taken')).resolves.toBe('taken');

    await expect(owner).resolves.toEqual({ role: 'owner', value: 'a' });
    expect(log).toEqual(['a:start', 'a:end']);
  });
});

describe('singleFlight takeover (Web Locks without storage)', () => {
  // Review finding sdk-core-r4-2: with Web Locks but a localStorage that refuses writes (the host
  // page filled its quota), no lease was written, and the waiting tab stole the lock after its own
  // TTL and ran a second full collection next to the owner's.
  it('does not steal the lock on a timer when no lease can be written', async () => {
    const { tab } = origin(true);
    const full = new MemoryStorage();
    full.setItem = () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    };
    const scope = () => ({ ...tab(), localStorage: full });
    const log: string[] = [];
    const owner = singleFlight('sid', task(log, 'a', 400), { scope: scope(), ttlMs: 100 });
    await vi.waitFor(() => expect(log).toEqual(['a:start']));
    const follower = singleFlight('sid', task(log, 'b', 5), { scope: scope(), ttlMs: 100 });
    await expect(owner).resolves.toEqual({ role: 'owner', value: 'a' });
    await follower;
    expect(log.slice(0, 2)).toEqual(['a:start', 'a:end']);
  });
});

describe('singleFlight takeover (Web Locks, nearly full storage)', () => {
  /** A localStorage with `free()` characters left beside what it holds. */
  class QuotaStorage extends MemoryStorage {
    constructor(readonly free: () => number) {
      super();
    }
    override setItem(key: string, value: string) {
      const used = [...this.map].reduce(
        (sum, [k, v]) => sum + (k === key ? 0 : k.length + v.length),
        0,
      );
      if (used + key.length + value.length > this.free()) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      super.setItem(key, value);
    }
  }

  // Review findings sdk-core-r4-2 and r5-3: the storage took the 13-character probe but not the
  // owner's lease, and a waiting tab read the missing lease as one that ran out.
  it('does not read a lease that was never written as one that ran out', async () => {
    const { tab } = origin(true);
    const storage = new QuotaStorage(() => 40);
    const scope = () => ({ ...tab(), localStorage: storage });
    const log: string[] = [];
    const owner = singleFlight('sid', task(log, 'a', 500), { scope: scope(), ttlMs: 100 });
    await vi.waitFor(() => expect(log).toEqual(['a:start']));
    const other = await singleFlight('sid', task(log, 'b', 5), { scope: scope(), ttlMs: 100 });
    expect(other).toMatchObject({ role: 'follower', completion: { payloadId: 'a-payload' } });
    await owner;
    expect(log).toEqual(['a:start', 'a:end']);
  });

  it('nor when the storage had room only for the tab that waits', async () => {
    const { tab } = origin(true);
    let free = 0;
    const storage = new QuotaStorage(() => free);
    const scope = () => ({ ...tab(), localStorage: storage });
    const log: string[] = [];
    const owner = singleFlight('sid', task(log, 'a', 500), { scope: scope(), ttlMs: 100 });
    await vi.waitFor(() => expect(log).toEqual(['a:start']));
    free = 10_000;
    await singleFlight('sid', task(log, 'b', 5), { scope: scope(), ttlMs: 100 });
    await owner;
    expect(log.slice(0, 2)).toEqual(['a:start', 'a:end']);
  });
});

describe('singleFlight takeover (localStorage lease)', () => {
  it('waits as long as the owner renews its lease, past four of its own TTLs', async () => {
    const { tab, storage } = origin(false);
    const log: string[] = [];
    // An upload on a slow link: the owner's run outlasts four TTLs of the waiting tab.
    const owner = singleFlight('sid', task(log, 'a', 600), { scope: tab(), ttlMs: 100 });
    await vi.waitFor(() => expect(leaseOf(storage)?.owner).toBeTruthy());
    const follower = await singleFlight('sid', task(log, 'b', 5), { scope: tab(), ttlMs: 100 });

    expect(follower).toMatchObject({ role: 'follower', completion: { payloadId: 'a-payload' } });
    await expect(owner).resolves.toEqual({ role: 'owner', value: 'a' });
    expect(log).toEqual(['a:start', 'a:end']);
  });

  it('takes over once the owner stops renewing its lease', async () => {
    const { tab, storage } = origin(false);
    // An owner that renews its lease, then freezes: the renewals stop and no completion comes.
    let expiresAt = 0;
    const renew = () => {
      expiresAt = Date.now() + 200;
      storage.setItem(LEASE, JSON.stringify({ owner: 'frozen', expiresAt }));
    };
    renew();
    const renewal = setInterval(renew, 20);
    setTimeout(() => clearInterval(renewal), 500);

    let startedAt = 0;
    const outcome = await singleFlight(
      'sid',
      async () => {
        startedAt = Date.now();
        return {
          value: 'b',
          completion: { payloadId: 'b', mode: 'full', at: Date.now(), ok: true },
        };
      },
      { scope: tab(), ttlMs: 100 },
    );

    expect(outcome).toEqual({ role: 'owner', value: 'b' });
    expect(startedAt).toBeGreaterThanOrEqual(expiresAt);
  });

  it('does not wait for a lease that promises more than any owner can', async () => {
    const { tab, storage } = origin(false);
    storage.setItem(LEASE, JSON.stringify({ owner: 'broken', expiresAt: Date.now() + 3_600_000 }));
    const outcome = await singleFlight('sid', task([], 'b', 5), { scope: tab() });
    expect(outcome).toEqual({ role: 'owner', value: 'b' });
  });
});

describe('singleFlight across processes (Web Locks)', () => {
  /**
   * Two tabs in separate processes, as WebKit runs them: the lock is granted at once, but each tab
   * sees the other's storage writes and broadcasts only `lagMs` later.
   */
  function laggyOrigin(lagMs: number) {
    const locks = new FakeLocks();
    const views: MemoryStorage[] = [];
    const channels = new Set<{ name: string; onmessage: ((e: MessageEvent) => void) | null }>();
    class Channel {
      onmessage: ((e: MessageEvent) => void) | null = null;
      constructor(readonly name: string) {
        channels.add(this);
      }
      postMessage(data: unknown) {
        for (const other of channels) {
          if (other === this || other.name !== this.name) continue;
          setTimeout(() => other.onmessage?.({ data } as MessageEvent), lagMs);
        }
      }
      close() {
        channels.delete(this);
      }
    }
    const tab = () => {
      const view = new MemoryStorage();
      views.push(view);
      const storage = {
        get length() {
          return view.length;
        },
        key: (index: number) => view.key(index),
        getItem: (key: string) => view.getItem(key),
        setItem(key: string, value: string) {
          view.setItem(key, value);
          for (const other of views) {
            if (other !== view) setTimeout(() => other.setItem(key, value), lagMs);
          }
        },
        removeItem(key: string) {
          view.removeItem(key);
          for (const other of views) {
            if (other !== view) setTimeout(() => other.removeItem(key), lagMs);
          }
        },
      };
      return { navigator: { locks }, localStorage: storage, BroadcastChannel: Channel };
    };
    return { tab };
  }

  it('waits for an owner completion that arrives after the lock, instead of collecting again', async () => {
    // CI regression (WebKit on Linux): the second tab got the lock before it could see the
    // owner's completion, collected again and reused the page nonce.
    const { tab } = laggyOrigin(40);
    const log: string[] = [];
    const [a, b] = await Promise.all([
      singleFlight('sid', task(log, 'a', 60), { scope: tab() }),
      singleFlight('sid', task(log, 'b', 60), { scope: tab() }),
    ]);
    expect([a.role, b.role].sort()).toEqual(['follower', 'owner']);
    expect(log.filter((entry) => entry.endsWith(':start'))).toHaveLength(1);
  });

  it('collects after the grace period when the owner went away without a completion', async () => {
    const { tab } = laggyOrigin(40);
    const log: string[] = [];
    const owner = tab();
    const gone = singleFlight(
      'sid',
      async () => {
        log.push('a:start');
        await sleep(30);
        throw new Error('tab closed');
      },
      { scope: owner },
    );
    const waiting = singleFlight('sid', task(log, 'b', 10), { scope: tab() });
    await expect(gone).rejects.toThrow('tab closed');
    expect((await waiting).role).toBe('owner');
    expect(log).toEqual(['a:start', 'b:start', 'b:end']);
  });
});
