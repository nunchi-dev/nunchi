import { errorOf, settle } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';
import { randomId } from '../../core/uuid.js';

// Persistence audit (catalog S1): which first-party stores keep what the SDK writes.
//
// A long-lived identifier is kept only for visitors who opted in to the research dataset, like the
// server's `nunchi_vid` cookie (server-api.md, "Visitor cookie"): the consent UI reports that
// opt-in as the granted permission `research-contribution`. Every other run is a probe that leaves
// nothing behind: it writes a fixed value that is the same for every visitor, reads it back and
// removes it again, which also removes an identifier kept from an earlier opt-in.
//
// With the grant the same random id is written to every store when all of them are empty, and later
// runs report which stores still hold it, so deletion habits and private modes become visible. No
// respawning (ADR 0004): an id found in one store is never copied into another. The id expires
// after the contribution's retention (30 days) and is removed once expired; every run with the
// grant renews it in the stores that still hold it, as the contribution itself is renewed.

/** The granted permission that stands for the research-contribution opt-in. */
export const RESEARCH_CONTRIBUTION = 'research-contribution';
/** The probe value: identical for every visitor, so it identifies no one. */
const PROBE_VALUE = 'nunchi-storage-probe';
const TTL_DAYS = 30;
const DAY_SECONDS = 86_400;
/** `<32 hex id>.<expiry in Unix seconds>` */
const STORED_ID = /^([0-9a-f]{32})\.(\d{1,12})$/;

const KEY = 'nunchi:audit';
const IDB_NAME = 'nunchi-audit';
const IDB_STORE = 'ids';
const CACHE_NAME = 'nunchi-audit';
const CACHE_URL = '/__nunchi_audit__';
const OPFS_FILE = 'nunchi-audit.txt';
const STORES = ['localStorage', 'indexedDB', 'cacheStorage', 'opfs'] as const;
type Store = (typeof STORES)[number];
/** A store the persistence audit uses. */
export type PersistenceStore = Store;
const STEP_TIMEOUT_MS = 800;

/** Raw persistence audit (registry: storage.persistence-audit, catalog S1). */
export interface PersistenceAuditRaw {
  /**
   * `probe` without the research-contribution grant: no identifier is read, written or kept.
   * `audit` with it.
   */
  readonly mode: 'probe' | 'audit';
  /**
   * Probe mode: per store, whether the fixed probe value could be written and read back (it is
   * removed again); `null` when the store is unreachable. `null` in audit mode.
   */
  readonly writable: Record<Store, boolean | null> | null;
  /**
   * Audit mode: the audit id found in each store; `null` when the store is empty, held an expired
   * id (see `expired`) or is unreachable. `null` in probe mode.
   */
  readonly found: Record<Store, string | null> | null;
  /**
   * Audit mode: the stores whose id had outlived the contribution's retention and was removed; the
   * id itself is not recorded. It tells the end of the retention from a store the visitor
   * cleared. `null` in probe mode.
   */
  readonly expired: readonly Store[] | null;
  /** Stores the SDK could not read or probe (blocked, unsupported, timed out). */
  readonly errors: Partial<Record<Store, SignalError>>;
  /**
   * Audit mode: the new id written to every store because all of them were empty, else `null`. An
   * id that is found is not reported here: its expiry is renewed in the stores that hold it.
   */
  readonly written: string | null;
  readonly writeErrors: Partial<Record<Store, SignalError>>;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function factoryOf(scope: object): IDBFactory {
  const factory = readProp(scope, 'indexedDB') as IDBFactory | undefined;
  if (!factory) throw new Error('indexedDB is not available');
  return factory;
}

async function openDb(scope: object): Promise<IDBDatabase> {
  const request = factoryOf(scope).open(IDB_NAME, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(IDB_STORE);
  return idbRequest(request);
}

function cachesOf(scope: object): CacheStorage {
  const caches = readProp(scope, 'caches') as CacheStorage | undefined;
  if (!caches) throw new Error('caches is not available');
  return caches;
}

async function opfsRoot(scope: object): Promise<FileSystemDirectoryHandle> {
  const storage = readProp(readProp(scope, 'navigator'), 'storage') as StorageManager | undefined;
  if (typeof storage?.getDirectory !== 'function') throw new Error('OPFS is not available');
  return storage.getDirectory();
}

const access: Record<
  Store,
  {
    read(scope: object): Promise<string | null>;
    write(scope: object, value: string): Promise<void>;
    /** Removes everything the audit created in the store, whatever it holds. */
    remove(scope: object): Promise<void>;
  }
> = {
  localStorage: {
    async read(scope) {
      return (readProp(scope, 'localStorage') as Storage).getItem(KEY);
    },
    async write(scope, value) {
      (readProp(scope, 'localStorage') as Storage).setItem(KEY, value);
    },
    async remove(scope) {
      (readProp(scope, 'localStorage') as Storage).removeItem(KEY);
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
    async write(scope, value) {
      const db = await openDb(scope);
      try {
        const transaction = db.transaction(IDB_STORE, 'readwrite');
        await idbRequest(transaction.objectStore(IDB_STORE).put(value, KEY));
      } finally {
        db.close();
      }
    },
    async remove(scope) {
      // Opening the database to read it creates it, so the whole database goes.
      await idbRequest(factoryOf(scope).deleteDatabase(IDB_NAME) as IDBRequest<unknown>);
    },
  },
  cacheStorage: {
    async read(scope) {
      const caches = cachesOf(scope);
      if (!(await caches.has(CACHE_NAME))) return null;
      const response = await (await caches.open(CACHE_NAME)).match(CACHE_URL);
      return response ? await response.text() : null;
    },
    async write(scope, value) {
      // cache.put stores a synthetic response: nothing is fetched.
      await (await cachesOf(scope).open(CACHE_NAME)).put(
        CACHE_URL,
        new Response(value, { headers: { 'Content-Type': 'text/plain' } }),
      );
    },
    async remove(scope) {
      await cachesOf(scope).delete(CACHE_NAME);
    },
  },
  opfs: {
    async read(scope) {
      const root = await opfsRoot(scope);
      try {
        const handle = await root.getFileHandle(OPFS_FILE);
        return await (await handle.getFile()).text();
      } catch (error) {
        if ((error as { name?: string })?.name === 'NotFoundError') return null;
        throw error;
      }
    },
    async write(scope, value) {
      const root = await opfsRoot(scope);
      const handle = await root.getFileHandle(OPFS_FILE, { create: true });
      const writable = await (
        handle as FileSystemFileHandle & {
          createWritable(): Promise<FileSystemWritableFileStream>;
        }
      ).createWritable();
      await writable.write(value);
      await writable.close();
    },
    async remove(scope) {
      const root = await opfsRoot(scope);
      try {
        await root.removeEntry(OPFS_FILE);
      } catch (error) {
        if ((error as { name?: string })?.name !== 'NotFoundError') throw error;
      }
    },
  },
};

/**
 * Probe mode for one store: write the fixed value, read it back and remove it. The removal is
 * chained to the operations, not to the time bound, so a slow store is still cleaned up after the
 * collector has given up waiting.
 */
function probeStore(scope: object, store: Store): Promise<boolean> {
  const ops = access[store];
  return (async () => {
    try {
      await ops.write(scope, PROBE_VALUE);
      return (await ops.read(scope)) === PROBE_VALUE;
    } finally {
      await ops.remove(scope);
    }
  })();
}

function nowSeconds(scope: object): number {
  const DateCtor = (readProp(scope, 'Date') as DateConstructor | undefined) ?? Date;
  return Math.floor(DateCtor.now() / 1000);
}

async function probe(scope: object): Promise<PersistenceAuditRaw> {
  const writable = {} as Record<Store, boolean | null>;
  const errors: Partial<Record<Store, SignalError>> = {};
  await Promise.all(
    STORES.map(async (store) => {
      const result = await settle(
        Promise.resolve().then(() => probeStore(scope, store)),
        STEP_TIMEOUT_MS * 2,
        `${store} probe`,
      );
      writable[store] = result.ok ? result.value : null;
      const error = errorOf(result);
      if (error) errors[store] = error;
    }),
  );
  return {
    mode: 'probe',
    writable,
    found: null,
    expired: null,
    errors,
    written: null,
    writeErrors: {},
  };
}

/**
 * Scopes (pages) in which the visitor withdrew the opt-in: clearPersistenceAudit() marks them, and
 * no audit writes an id there any more, also one that was queued before the withdrawal with the
 * grant it had then. A later opt-in takes effect from the next page.
 */
const withdrawn = new WeakSet<object>();

/**
 * Audit writes still in flight, per page. The time bound of a write only stops waiting for it: a
 * slow store (an OPFS or Cache Storage write can take seconds) lands later.
 */
const writing = new WeakMap<object, Set<Promise<unknown>>>();

function trackWrites(scope: object, landed: Promise<unknown>): void {
  const set = writing.get(scope) ?? new Set<Promise<unknown>>();
  writing.set(scope, set);
  set.add(landed);
  void landed.then(() => set.delete(landed));
}

async function clearStores(scope: object): Promise<Partial<Record<Store, SignalError>>> {
  const errors: Partial<Record<Store, SignalError>> = {};
  await Promise.all(
    STORES.filter((store) => offered(scope, store)).map(async (store) => {
      const result = await settle(
        Promise.resolve().then(() => access[store].remove(scope)),
        STEP_TIMEOUT_MS,
        `${store} clear`,
      );
      const error = errorOf(result);
      if (error) errors[store] = error;
    }),
  );
  return errors;
}

async function audit(scope: object): Promise<PersistenceAuditRaw> {
  const now = nowSeconds(scope);
  const found = {} as Record<Store, string | null>;
  const errors: Partial<Record<Store, SignalError>> = {};
  const outlived = new Set<Store>();
  await Promise.all(
    STORES.map(async (store) => {
      const result = await settle(
        Promise.resolve().then(async () => {
          const value = await access[store].read(scope);
          if (value === null) return null;
          const match = STORED_ID.exec(value);
          if (match && Number(match[2]) > now) return match[1] as string;
          // Expired, or not a value this audit wrote: removed. An expired id is recorded as such,
          // so that the end of its retention does not look like a store the visitor cleared.
          if (match) outlived.add(store);
          await access[store].remove(scope);
          return null;
        }),
        STEP_TIMEOUT_MS,
        `${store} read`,
      );
      found[store] = result.ok ? result.value : null;
      const error = errorOf(result);
      if (error) errors[store] = error;
    }),
  );
  const readable = STORES.filter((store) => !errors[store]);
  const empty = readable.length > 0 && readable.every((store) => found[store] === null);
  let written: string | null = null;
  const writeErrors: Partial<Record<Store, SignalError>> = {};
  // A withdrawal while the stores were read: write nothing.
  if (!withdrawn.has(scope)) {
    const expiry = now + TTL_DAYS * DAY_SECONDS;
    if (empty) written = `${randomId(scope)}${randomId(scope)}`;
    // A new id goes to every readable store. An id that was found keeps to the stores that hold
    // it (no respawning), where its expiry is renewed: the grant renews the contribution's
    // retention, and the id must not run out before it.
    const targets = readable.filter((store) => written !== null || found[store] !== null);
    const writes = targets.map((store) => {
      const id = written ?? (found[store] as string);
      return {
        store,
        done: Promise.resolve().then(() => access[store].write(scope, `${id}.${expiry}`)),
      };
    });
    const landed = Promise.allSettled(writes.map(({ done }) => done));
    trackWrites(scope, landed);
    // A withdrawal before every write landed or failed: the clear of clearPersistenceAudit() may
    // have come before a write. The stores are cleared again once all of them did, however long
    // that takes, also after this audit returned.
    const cleared = landed.then(() => (withdrawn.has(scope) ? clearStores(scope) : undefined));
    await Promise.all(
      writes.map(async ({ store, done }) => {
        const error = errorOf(await settle(done, STEP_TIMEOUT_MS, `${store} write`));
        if (error) writeErrors[store] = error;
      }),
    );
    if (withdrawn.has(scope)) {
      written = null;
      await settle(cleared, STEP_TIMEOUT_MS, 'clear');
    }
  }
  return {
    mode: 'audit',
    writable: null,
    found,
    expired: STORES.filter((store) => outlived.has(store)),
    errors,
    written,
    writeErrors,
  };
}

/** Whether the browser offers `store` here at all: a store it does not offer holds nothing. */
function offered(scope: object, store: Store): boolean {
  switch (store) {
    case 'localStorage':
      return readProp(scope, 'localStorage') != null;
    case 'indexedDB':
      return readProp(scope, 'indexedDB') != null;
    case 'cacheStorage':
      return readProp(scope, 'caches') != null;
    case 'opfs':
      return (
        typeof readProp(readProp(readProp(scope, 'navigator'), 'storage'), 'getDirectory') ===
        'function'
      );
  }
}

/**
 * Removes the audit id, and everything else the audit created, from every store, without
 * collecting or sending anything. For the consent UI: call it when the visitor withdraws the
 * research opt-in or deletes their results. A run without the grant removes the id too, but only
 * on a later visit. From then on this page keeps no audit id, also from an audit that was queued
 * with the grant before the withdrawal; a later opt-in takes effect from the next page. Audit
 * writes still in flight are waited for first, within a bound: a write would land after the clear,
 * and a file still open for writing cannot be removed. A write that takes longer is cleared when it
 * lands. Resolves with the stores that could not be cleared.
 */
export async function clearPersistenceAudit(
  scope: object = globalThis,
): Promise<Partial<Record<PersistenceStore, SignalError>>> {
  withdrawn.add(scope);
  const inFlight = [...(writing.get(scope) ?? [])];
  if (inFlight.length > 0) await settle(Promise.all(inFlight), STEP_TIMEOUT_MS, 'audit writes');
  return clearStores(scope);
}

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
    consentGrant: RESEARCH_CONTRIBUTION,
    probeValue: PROBE_VALUE,
    ttlDays: TTL_DAYS,
    localStorageKey: KEY,
    indexedDB: `${IDB_NAME}/${IDB_STORE}/${KEY}`,
    cache: `${CACHE_NAME} ${CACHE_URL}`,
    opfsFile: OPFS_FILE,
  },
  async collect({ env, grantedPermissions }) {
    return grantedPermissions.includes(RESEARCH_CONTRIBUTION) && !withdrawn.has(env.global)
      ? audit(env.global)
      : probe(env.global);
  },
};
