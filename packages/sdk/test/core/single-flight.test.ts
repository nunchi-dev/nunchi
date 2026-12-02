import { describe, expect, it } from 'vitest';
import { recentCompletion, singleFlight } from '../../src/core/single-flight.js';

/** Minimal Web Locks: exclusive locks, ifAvailable, steal and abortable queued requests. */
class FakeLocks {
  #held = new Set<string>();
  #queue = new Map<string, Array<() => void>>();

  async request(
    name: string,
    options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<unknown>,
  ): Promise<unknown> {
    if (options.steal) this.#held.delete(name);
    if (this.#held.has(name)) {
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
    this.#held.add(name);
    try {
      return await callback({ name });
    } finally {
      this.#held.delete(name);
      this.#queue.get(name)?.shift()?.();
    }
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
  return { tab, storage };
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
  }

  it('lets a later tab retry when the payload of the owner went unacknowledged', async () => {
    const { tab } = origin(true);
    const log: string[] = [];
    await singleFlight('sid', task(log, 'a', 1, false), { scope: tab() });
    const later = await singleFlight('sid', task(log, 'b', 1), { scope: tab() });
    expect(later.role).toBe('owner');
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

  it('exposes the recent completion marker', async () => {
    const { tab } = origin(true);
    const scope = tab();
    await singleFlight('sid', task([], 'a', 1), { scope });
    expect(recentCompletion(scope, 'sid', 10_000)?.payloadId).toBe('a-payload');
    expect(recentCompletion(scope, 'other', 10_000)).toBeNull();
  });
});
