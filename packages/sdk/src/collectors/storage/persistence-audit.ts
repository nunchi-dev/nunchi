import { errorOf, settle } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';
import { randomId } from '../../core/uuid.js';

// Persistence audit (catalog S1): the same random audit id is written to several first-party
// stores; on later visits the SDK reports which stores still hold it, so deletion habits and
// private modes become visible. The server compares with its HttpOnly cookie.
//
// No respawning (ADR 0004): an id found in one store is never copied into another. A new id is
// written only when every store is empty (a first visit or a full clear).

const KEY = 'nunchi:audit';
const IDB_NAME = 'nunchi-audit';
const IDB_STORE = 'ids';
const CACHE_NAME = 'nunchi-audit';
const CACHE_URL = '/__nunchi_audit__';
const OPFS_FILE = 'nunchi-audit.txt';
const STORES = ['localStorage', 'indexedDB', 'cacheStorage', 'opfs'] as const;
type Store = (typeof STORES)[number];
const STEP_TIMEOUT_MS = 800;

/** Raw persistence audit (registry: storage.persistence-audit, catalog S1). */
export interface PersistenceAuditRaw {
  /** The audit id found in each store; `null` when the store is empty or unreachable. */
  readonly found: Record<Store, string | null>;
  /** Stores the SDK could not read (blocked, unsupported, timed out). */
  readonly errors: Partial<Record<Store, SignalError>>;
  /** The new id written to every store because all of them were empty, else `null`. */
  readonly written: string | null;
  readonly writeErrors: Partial<Record<Store, SignalError>>;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

async function openDb(scope: object): Promise<IDBDatabase> {
  const factory = readProp(scope, 'indexedDB') as IDBFactory | undefined;
  if (!factory) throw new Error('indexedDB is not available');
  const request = factory.open(IDB_NAME, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(IDB_STORE);
  return idbRequest(request);
}

const access: Record<
  Store,
  { read(scope: object): Promise<string | null>; write(scope: object, id: string): Promise<void> }
> = {
  localStorage: {
    async read(scope) {
      return (readProp(scope, 'localStorage') as Storage).getItem(KEY);
    },
    async write(scope, id) {
      (readProp(scope, 'localStorage') as Storage).setItem(KEY, id);
    },
  },
  indexedDB: {
    async read(scope) {
      const db = await openDb(scope);
      try {
        const value = await idbRequest(db.transaction(IDB_STORE).objectStore(IDB_STORE).get(KEY));
        return typeof value === 'string' ? value : null;
      } finally {
        db.close();
      }
    },
    async write(scope, id) {
      const db = await openDb(scope);
      try {
        await idbRequest(
          db.transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE).put(id, KEY),
        );
      } finally {
        db.close();
      }
    },
  },
  cacheStorage: {
    async read(scope) {
      const caches = readProp(scope, 'caches') as CacheStorage | undefined;
      if (!caches) throw new Error('caches is not available');
      if (!(await caches.has(CACHE_NAME))) return null;
      const response = await (await caches.open(CACHE_NAME)).match(CACHE_URL);
      return response ? await response.text() : null;
    },
    async write(scope, id) {
      const caches = readProp(scope, 'caches') as CacheStorage;
      // cache.put stores a synthetic response: nothing is fetched.
      await (await caches.open(CACHE_NAME)).put(
        CACHE_URL,
        new Response(id, { headers: { 'Content-Type': 'text/plain' } }),
      );
    },
  },
  opfs: {
    async read(scope) {
      const storage = readProp(readProp(scope, 'navigator'), 'storage') as StorageManager;
      const root = await storage.getDirectory();
      try {
        const handle = await root.getFileHandle(OPFS_FILE);
        return await (await handle.getFile()).text();
      } catch (error) {
        if ((error as { name?: string })?.name === 'NotFoundError') return null;
        throw error;
      }
    },
    async write(scope, id) {
      const storage = readProp(readProp(scope, 'navigator'), 'storage') as StorageManager;
      const root = await storage.getDirectory();
      const handle = await root.getFileHandle(OPFS_FILE, { create: true });
      const writable = await (
        handle as FileSystemFileHandle & {
          createWritable(): Promise<FileSystemWritableFileStream>;
        }
      ).createWritable();
      await writable.write(id);
      await writable.close();
    },
  },
};

export const persistenceAuditCollector: Collector<PersistenceAuditRaw> = {
  id: 'storage.persistence-audit',
  version: 1,
  tier: 'T1',
  stability: 'V',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 4000,
  params: {
    stores: [...STORES],
    localStorageKey: KEY,
    indexedDB: `${IDB_NAME}/${IDB_STORE}/${KEY}`,
    cache: `${CACHE_NAME} ${CACHE_URL}`,
    opfsFile: OPFS_FILE,
  },
  async collect({ env }) {
    const scope = env.global;
    const found = {} as Record<Store, string | null>;
    const errors: Partial<Record<Store, SignalError>> = {};
    await Promise.all(
      STORES.map(async (store) => {
        const result = await settle(
          Promise.resolve().then(() => access[store].read(scope)),
          STEP_TIMEOUT_MS,
          `${store} read`,
        );
        found[store] = result.ok && typeof result.value === 'string' ? result.value : null;
        const error = errorOf(result);
        if (error) errors[store] = error;
      }),
    );
    const readable = STORES.filter((store) => !errors[store]);
    const empty = readable.length > 0 && readable.every((store) => found[store] === null);
    let written: string | null = null;
    const writeErrors: Partial<Record<Store, SignalError>> = {};
    if (empty) {
      written = `${randomId(scope)}${randomId(scope)}`;
      const id = written;
      await Promise.all(
        readable.map(async (store) => {
          const result = await settle(
            Promise.resolve().then(() => access[store].write(scope, id)),
            STEP_TIMEOUT_MS,
            `${store} write`,
          );
          const error = errorOf(result);
          if (error) writeErrors[store] = error;
        }),
      );
    }
    return { found, errors, written, writeErrors };
  },
};
