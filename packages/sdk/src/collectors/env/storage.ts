import { errorOf, finiteOrNull, settle } from '../../core/probe.js';
import { asBoolean, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

/** Raw storage quota, persistence and availability (registry: env.storage, catalog B7). */
export interface StorageRaw {
  /** `navigator.storage.estimate()`: Chromium grants about 60% of the disk; private modes less. */
  readonly quota: number | null;
  readonly usage: number | null;
  readonly estimateError: SignalError | null;
  /** `navigator.storage.persisted()` (never `persist()`, which can prompt). */
  readonly persisted: boolean | null;
  readonly cookieEnabled: boolean | null;
  /** Whether each storage API is reachable here (accessing some throws when blocked). */
  readonly available: Record<string, boolean>;
}

function reachable(scope: object, key: string): boolean {
  try {
    const value = (scope as Record<string, unknown>)[key];
    return value !== undefined && value !== null;
  } catch {
    return false; // SecurityError: storage blocked for this context
  }
}

export const storageCollector: Collector<StorageRaw> = {
  id: 'env.storage',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  requires: { secureContext: true },
  timeoutMs: 1500,
  async collect({ env }) {
    const scope = env.global;
    const navigator = readProp(scope, 'navigator');
    const storage = readProp(navigator, 'storage');
    const estimateFn = readProp(storage, 'estimate');
    const persistedFn = readProp(storage, 'persisted');
    const estimate =
      typeof estimateFn === 'function'
        ? await settle(
            (estimateFn as () => Promise<StorageEstimate>).call(storage),
            1000,
            'estimate',
          )
        : null;
    const persisted =
      typeof persistedFn === 'function'
        ? await settle((persistedFn as () => Promise<boolean>).call(storage), 1000, 'persisted')
        : null;
    return {
      quota: estimate?.ok ? finiteOrNull(readProp(estimate.value, 'quota')) : null,
      usage: estimate?.ok ? finiteOrNull(readProp(estimate.value, 'usage')) : null,
      estimateError: estimate ? errorOf(estimate) : null,
      persisted: persisted?.ok ? asBoolean(persisted.value) : null,
      cookieEnabled: asBoolean(readProp(navigator, 'cookieEnabled')),
      available: {
        localStorage: reachable(scope, 'localStorage'),
        sessionStorage: reachable(scope, 'sessionStorage'),
        indexedDB: reachable(scope, 'indexedDB'),
        caches: reachable(scope, 'caches'),
        serviceWorker: readProp(navigator, 'serviceWorker') !== undefined,
        opfs: typeof readProp(storage, 'getDirectory') === 'function',
        storageBuckets: readProp(navigator, 'storageBuckets') !== undefined,
      },
    };
  },
};
