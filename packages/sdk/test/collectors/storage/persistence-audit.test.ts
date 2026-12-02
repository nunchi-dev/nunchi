import { describe, expect, it } from 'vitest';
import { persistenceAuditCollector } from '../../../src/collectors/storage/persistence-audit.js';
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

describe('storage.persistence-audit', () => {
  it('writes one new id to every reachable store on a first visit', async () => {
    const localStorage = new MemoryStorage();
    const caches = memoryCaches();
    const scope = { localStorage, caches };
    const raw = await persistenceAuditCollector.collect(fakeContext(scope));
    expect(raw.found).toEqual({
      localStorage: null,
      indexedDB: null,
      cacheStorage: null,
      opfs: null,
    });
    expect(Object.keys(raw.errors).sort()).toEqual(['indexedDB', 'opfs']);
    expect(raw.written).toMatch(/^[0-9a-f]{32}$/);
    expect(localStorage.getItem('nunchi:audit')).toBe(raw.written);
    expect(caches.stores.get('nunchi-audit')?.get('/__nunchi_audit__')).toBe(raw.written);
  });

  it('reports surviving ids on a later visit', async () => {
    const scope = { localStorage: new MemoryStorage(), caches: memoryCaches() };
    const first = await persistenceAuditCollector.collect(fakeContext(scope));
    const second = await persistenceAuditCollector.collect(fakeContext(scope));
    expect(second.found).toMatchObject({
      localStorage: first.written,
      cacheStorage: first.written,
    });
    expect(second.written).toBeNull();
  });

  it('never respawns an id into a store that was cleared', async () => {
    const localStorage = new MemoryStorage();
    const caches = memoryCaches();
    const scope = { localStorage, caches };
    const first = await persistenceAuditCollector.collect(fakeContext(scope));
    localStorage.map.clear(); // the visitor cleared site data for one store
    const second = await persistenceAuditCollector.collect(fakeContext(scope));
    expect(second.found).toMatchObject({ localStorage: null, cacheStorage: first.written });
    expect(second.written).toBeNull();
    expect(localStorage.getItem('nunchi:audit')).toBeNull();
  });
});
