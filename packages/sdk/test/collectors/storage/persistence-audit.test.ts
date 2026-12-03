import { describe, expect, it, vi } from 'vitest';
import {
  clearPersistenceAudit,
  persistenceAuditCollector,
  RESEARCH_CONTRIBUTION,
} from '../../../src/collectors/storage/persistence-audit.js';
import { fakeContext } from '../../fake-env.js';

class MemoryStorage {
  readonly map = new Map<string, string>();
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

/** Cache Storage keeping synthetic responses in memory. */
function memoryCaches() {
  const stores = new Map<string, Map<string, string>>();
  return {
    stores,
    async has(name: string) {
      return stores.has(name);
    },
    async delete(name: string) {
      return stores.delete(name);
    },
    async open(name: string) {
      const store = stores.get(name) ?? new Map<string, string>();
      stores.set(name, store);
      return {
        async match(url: string) {
          const body = store.get(url);
          return body === undefined ? undefined : new Response(body);
        },
        async put(url: string, response: Response) {
          store.set(url, await response.text());
        },
      };
    },
  };
}

/**
 * OPFS keeping files in memory. As in Chromium, a file open for writing cannot be removed, and
 * `hold()` keeps every write open until it is released.
 */
function memoryOpfs() {
  const files = new Map<string, string>();
  const open = new Set<string>();
  let gate: Promise<void> = Promise.resolve();
  const root = {
    async getFileHandle(name: string, options?: { create?: boolean }) {
      if (!files.has(name)) {
        if (!options?.create) throw new DOMException('not found', 'NotFoundError');
        files.set(name, '');
      }
      return {
        async getFile() {
          return new Blob([files.get(name) ?? '']);
        },
        async createWritable() {
          open.add(name);
          let data = '';
          return {
            async write(value: string) {
              data = value;
            },
            async close() {
              await gate;
              files.set(name, data);
              open.delete(name);
            },
          };
        },
      };
    },
    async removeEntry(name: string) {
      if (open.has(name)) throw new DOMException('open for writing', 'NoModificationAllowedError');
      if (!files.delete(name)) throw new DOMException('not found', 'NotFoundError');
    },
  };
  return {
    files,
    storage: { getDirectory: async () => root },
    /** Files open for writing. */
    get writing() {
      return open.size;
    },
    hold(): () => void {
      let release: () => void = () => undefined;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => release();
    },
  };
}

const DAY = 86_400;
const NOW = 1_796_000_000; // Unix seconds
const fixedDate = (seconds: number) =>
  ({ now: () => seconds * 1000 }) as unknown as DateConstructor;

function scope(seconds = NOW) {
  return { localStorage: new MemoryStorage(), caches: memoryCaches(), Date: fixedDate(seconds) };
}

const opted = { grantedPermissions: [RESEARCH_CONTRIBUTION] };

describe('storage.persistence-audit without the research-contribution grant', () => {
  it('only probes the stores with a fixed value and leaves nothing behind', async () => {
    const target = scope();
    const raw = await persistenceAuditCollector.collect(fakeContext(target));
    expect(raw).toMatchObject({ mode: 'probe', found: null, written: null });
    expect(raw.writable).toEqual({
      localStorage: true,
      indexedDB: null,
      cacheStorage: true,
      opfs: null,
    });
    expect(Object.keys(raw.errors).sort()).toEqual(['indexedDB', 'opfs']);
    expect(target.localStorage.map.size).toBe(0);
    expect(target.caches.stores.size).toBe(0);
  });

  it('writes the same value for every visitor, so the probe identifies no one', async () => {
    const seen: string[] = [];
    const recording = new MemoryStorage();
    const setItem = recording.setItem.bind(recording);
    recording.setItem = (key: string, value: string) => {
      seen.push(value);
      setItem(key, value);
    };
    for (let i = 0; i < 2; i++) {
      await persistenceAuditCollector.collect(fakeContext({ localStorage: recording }));
    }
    expect(seen).toEqual(['nunchi-storage-probe', 'nunchi-storage-probe']);
  });

  it('removes an id kept from an earlier opt-in', async () => {
    const target = scope();
    const first = await persistenceAuditCollector.collect(fakeContext(target, opted));
    expect(first.written).toMatch(/^[0-9a-f]{32}$/);
    const probe = await persistenceAuditCollector.collect(fakeContext(target));
    expect(probe.mode).toBe('probe');
    expect(JSON.stringify(probe)).not.toContain(first.written as string);
    expect(target.localStorage.map.size).toBe(0);
    expect(target.caches.stores.size).toBe(0);
  });
});

describe('storage.persistence-audit with the research-contribution grant', () => {
  it('writes one new id that expires with the contribution to every reachable store', async () => {
    const target = scope();
    const raw = await persistenceAuditCollector.collect(fakeContext(target, opted));
    expect(raw.mode).toBe('audit');
    expect(raw.found).toEqual({
      localStorage: null,
      indexedDB: null,
      cacheStorage: null,
      opfs: null,
    });
    expect(raw.expired).toEqual([]);
    expect(raw.written).toMatch(/^[0-9a-f]{32}$/);
    const stored = `${raw.written}.${NOW + 30 * DAY}`;
    expect(target.localStorage.getItem('nunchi:audit')).toBe(stored);
    expect(target.caches.stores.get('nunchi-audit')?.get('/__nunchi_audit__')).toBe(stored);
  });

  it('reports surviving ids on a later visit', async () => {
    const target = scope();
    const first = await persistenceAuditCollector.collect(fakeContext(target, opted));
    const second = await persistenceAuditCollector.collect(fakeContext(target, opted));
    expect(second.found).toMatchObject({
      localStorage: first.written,
      cacheStorage: first.written,
    });
    expect(second.written).toBeNull();
  });

  it('never respawns an id into a store that was cleared', async () => {
    const target = scope();
    const first = await persistenceAuditCollector.collect(fakeContext(target, opted));
    target.localStorage.map.clear(); // the visitor cleared site data for one store
    const second = await persistenceAuditCollector.collect(fakeContext(target, opted));
    expect(second.found).toMatchObject({ localStorage: null, cacheStorage: first.written });
    expect(second.written).toBeNull();
    expect(target.localStorage.getItem('nunchi:audit')).toBeNull();
  });

  it('removes an expired id and starts a new one', async () => {
    const target = scope();
    const first = await persistenceAuditCollector.collect(fakeContext(target, opted));
    const later = { ...target, Date: fixedDate(NOW + 30 * DAY) };
    const second = await persistenceAuditCollector.collect(fakeContext(later, opted));
    expect(second.found).toEqual({
      localStorage: null,
      indexedDB: null,
      cacheStorage: null,
      opfs: null,
    });
    expect(second.written).toMatch(/^[0-9a-f]{32}$/);
    expect(second.written).not.toBe(first.written);
    // Review finding sdk-engine-hw-storage-r2-2: the end of the retention is recorded as such,
    // without the id, so it does not read as a visitor who cleared every store.
    expect(second.expired).toEqual(['localStorage', 'cacheStorage']);
    expect(JSON.stringify(second)).not.toContain(first.written as string);
  });

  it('renews the id on every run with the grant, as the contribution is renewed', async () => {
    // Day 0: opt-in. Day 20: the visitor contributes again. Day 35: the id is still there; before,
    // it ran out on day 30 and the audit showed four cleared stores and a new id.
    const target = scope();
    const first = await persistenceAuditCollector.collect(fakeContext(target, opted));
    const day20 = { ...target, Date: fixedDate(NOW + 20 * DAY) };
    const second = await persistenceAuditCollector.collect(fakeContext(day20, opted));
    expect(second.found).toMatchObject({ localStorage: first.written });
    expect(target.localStorage.getItem('nunchi:audit')).toBe(`${first.written}.${NOW + 50 * DAY}`);
    const day35 = { ...target, Date: fixedDate(NOW + 35 * DAY) };
    const third = await persistenceAuditCollector.collect(fakeContext(day35, opted));
    expect(third.found).toMatchObject({
      localStorage: first.written,
      cacheStorage: first.written,
    });
    expect(third.expired).toEqual([]);
    expect(third.written).toBeNull();
  });

  it('renews only the stores that still hold the id', async () => {
    const target = scope();
    const first = await persistenceAuditCollector.collect(fakeContext(target, opted));
    target.localStorage.map.clear();
    const later = { ...target, Date: fixedDate(NOW + 10 * DAY) };
    const second = await persistenceAuditCollector.collect(fakeContext(later, opted));
    expect(second.expired).toEqual([]); // cleared, not expired
    expect(target.localStorage.getItem('nunchi:audit')).toBeNull();
    expect(target.caches.stores.get('nunchi-audit')?.get('/__nunchi_audit__')).toBe(
      `${first.written}.${NOW + 40 * DAY}`,
    );
  });

  it('ignores and removes values it did not write', async () => {
    const target = scope();
    target.localStorage.setItem('nunchi:audit', 'something-else');
    const raw = await persistenceAuditCollector.collect(fakeContext(target, opted));
    expect(raw.found?.localStorage).toBeNull();
    expect(raw.expired).toEqual([]);
    expect(target.localStorage.getItem('nunchi:audit')).toMatch(/^[0-9a-f]{32}\.\d+$/);
  });
});

describe('clearPersistenceAudit', () => {
  // W7's consent UI: withdrawing the research opt-in or deleting the results has to remove the
  // audit id at once, without a payload (after a deletion there is no session to send it to).
  it('removes the audit id from every store, without collecting or sending', async () => {
    const target = scope();
    const fetched: string[] = [];
    Object.assign(target, {
      fetch: async (url: string) => {
        fetched.push(url);
        return new Response('{}');
      },
    });
    const first = await persistenceAuditCollector.collect(fakeContext(target, opted));
    expect(first.written).toMatch(/^[0-9a-f]{32}$/);
    expect(await clearPersistenceAudit(target)).toEqual({});
    expect(target.localStorage.map.size).toBe(0);
    expect(target.caches.stores.size).toBe(0);
    expect(fetched).toEqual([]);
  });

  it('skips stores the browser does not offer and reports stores it could not clear', async () => {
    const blocked = {
      localStorage: {
        removeItem() {
          throw new DOMException('blocked', 'SecurityError');
        },
      },
    };
    expect(await clearPersistenceAudit(blocked)).toEqual({
      localStorage: { name: 'SecurityError', message: 'blocked' },
    });
    expect(await clearPersistenceAudit({})).toEqual({});
  });
});

describe('clearPersistenceAudit and audits of the same page', () => {
  // Review finding sdk-engine-hw-storage-r2-3: an audit queued with the grant before the
  // withdrawal wrote the id again after clearPersistenceAudit had run.
  it('lets no later audit of the page write an id, whatever grant it was given', async () => {
    const target = scope();
    await clearPersistenceAudit(target);
    const raw = await persistenceAuditCollector.collect(fakeContext(target, opted));
    expect(raw.mode).toBe('probe');
    expect(raw.written).toBeNull();
    expect(target.localStorage.map.size).toBe(0);
    expect(target.caches.stores.size).toBe(0);
  });

  it('removes an id whose audit was reading the stores when the opt-in was withdrawn', async () => {
    const target = scope();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const has = target.caches.has.bind(target.caches);
    target.caches.has = async (name: string) => {
      await gate;
      return has(name);
    };
    const running = persistenceAuditCollector.collect(fakeContext(target, opted));
    await clearPersistenceAudit(target);
    release();
    const raw = await running;
    expect(raw.written).toBeNull();
    expect(target.localStorage.map.size).toBe(0);
    expect(target.caches.stores.size).toBe(0);
  });
});

describe('clearPersistenceAudit and audit writes still in flight', () => {
  // Review finding sdk-engine-hw-storage-r2-3 (round 3): the clear after a withdrawal waited only
  // for the time bound of the writes (800 ms). A slower write landed after it and kept the id, and
  // a file still open for writing could not be removed.
  function withOpfs() {
    const opfs = memoryOpfs();
    return { target: { ...scope(), navigator: { storage: opfs.storage } }, opfs };
  }

  it('waits for an audit write in flight before it clears', async () => {
    const { target, opfs } = withOpfs();
    const release = opfs.hold();
    const running = persistenceAuditCollector.collect(fakeContext(target, opted));
    await vi.waitFor(() => expect(opfs.writing).toBe(1));
    setTimeout(release, 300);
    expect(await clearPersistenceAudit(target)).toEqual({});
    expect(opfs.files.size).toBe(0);
    const raw = await running;
    expect(raw.written).toBeNull();
    expect(raw.writeErrors).toEqual({});
    expect(target.localStorage.map.size).toBe(0);
    expect(target.caches.stores.size).toBe(0);
  });

  it('removes an id that a write slower than its time bound lands after the withdrawal', async () => {
    const { target, opfs } = withOpfs();
    const release = opfs.hold();
    const running = persistenceAuditCollector.collect(fakeContext(target, opted));
    await vi.waitFor(() => expect(opfs.writing).toBe(1));
    // The write is still open when the clear's wait ends: the file cannot be removed yet.
    expect(Object.keys(await clearPersistenceAudit(target))).toEqual(['opfs']);
    const raw = await running;
    expect(raw.written).toBeNull();
    expect(raw.writeErrors.opfs?.name).toBe('TimeoutError');
    expect(opfs.files.size).toBe(1);
    release();
    await vi.waitFor(() => expect(opfs.files.size).toBe(0));
    expect(target.localStorage.map.size).toBe(0);
    expect(target.caches.stores.size).toBe(0);
  });
});
