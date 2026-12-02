import { type Attempt, errorOf, finiteOrNull, settle } from '../../core/probe.js';
import { asBoolean, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

/** Storage globals probed FingerprintJS-style: truthiness of `window.<name>`. */
const APIS = ['localStorage', 'sessionStorage', 'indexedDB', 'openDatabase'] as const;

/**
 * Shared bound of the concurrent estimate() and persisted() calls. It stays below the collector's
 * timeoutMs, so a stalled quota manager becomes `quotaError` data; at the timeout the runner
 * would drop the whole record, synchronous fields included.
 */
const QUOTA_WAIT_MS = 1000;

/**
 * Raw storage quota, persistence and availability (registry: env.storage, catalog B7; the `apis`,
 * `quota` and `quotaError` fields follow W9 contract §2).
 */
export interface StorageRaw {
  /**
   * Per params.apis: `"present"` when `!!window.<name>` is true, `"absent"` when false, otherwise
   * the name of the error the property access threw (`"SecurityError"` when storage is blocked).
   */
  readonly apis: Record<string, string>;
  /** `navigator.storage.estimate()`: Chromium grants about 60% of the disk; private modes less. */
  readonly quota: number | null;
  readonly quotaError: SignalError | null;
  readonly usage: number | null;
  /** `navigator.storage.persisted()` (never `persist()`, which can prompt). */
  readonly persisted: boolean | null;
  readonly cookieEnabled: boolean | null;
  /** Other storage APIs reachable here. */
  readonly available: Record<string, boolean>;
}

function apiState(scope: object, name: string): string {
  try {
    return (scope as Record<string, unknown>)[name] ? 'present' : 'absent';
  } catch (error) {
    return String((error as { name?: unknown } | null)?.name);
  }
}

function reachable(scope: object, key: string): boolean {
  try {
    const value = (scope as Record<string, unknown>)[key];
    return value !== undefined && value !== null;
  } catch {
    return false;
  }
}

/** `storage[method]()` bounded by QUOTA_WAIT_MS, or `null` when the method is missing. */
function bounded<T>(storage: unknown, method: string): Promise<Attempt<T>> | null {
  const fn = readProp(storage, method);
  return typeof fn === 'function'
    ? settle((fn as () => Promise<T>).call(storage), QUOTA_WAIT_MS, method)
    : null;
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
  params: { apis: [...APIS] },
  async collect({ env }) {
    const scope = env.global;
    const navigator = readProp(scope, 'navigator');
    const storage = readProp(navigator, 'storage');
    // Read before anything is awaited: whatever the quota manager does cannot cost these fields.
    const apis = Object.fromEntries(APIS.map((name) => [name, apiState(scope, name)]));
    const cookieEnabled = asBoolean(readProp(navigator, 'cookieEnabled'));
    const available = {
      caches: reachable(scope, 'caches'),
      serviceWorker: readProp(navigator, 'serviceWorker') !== undefined,
      opfs: typeof readProp(storage, 'getDirectory') === 'function',
      storageBuckets: readProp(navigator, 'storageBuckets') !== undefined,
    };
    // Both calls wait on the same quota manager, so they run side by side: a stall costs
    // QUOTA_WAIT_MS once, not once per call.
    const [estimate, persisted] = await Promise.all([
      bounded<StorageEstimate>(storage, 'estimate'),
      bounded<boolean>(storage, 'persisted'),
    ]);
    return {
      apis,
      quota: estimate?.ok ? finiteOrNull(readProp(estimate.value, 'quota')) : null,
      quotaError: estimate ? errorOf(estimate) : null,
      usage: estimate?.ok ? finiteOrNull(readProp(estimate.value, 'usage')) : null,
      persisted: persisted?.ok ? asBoolean(persisted.value) : null,
      cookieEnabled,
      available,
    };
  },
};
