import { settle } from '../../core/probe.js';
import { asString, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

// permissions.query never prompts; it only reports the current state.
const NAMES = [
  'accelerometer',
  'ambient-light-sensor',
  'background-fetch',
  'background-sync',
  'bluetooth',
  'camera',
  'captured-surface-control',
  'clipboard-read',
  'clipboard-write',
  'display-capture',
  'fullscreen',
  'geolocation',
  'gyroscope',
  'idle-detection',
  'keyboard-lock',
  'local-fonts',
  'local-network-access',
  'magnetometer',
  'microphone',
  'midi',
  'nfc',
  'notifications',
  'payment-handler',
  'periodic-background-sync',
  'persistent-storage',
  'pointer-lock',
  'push',
  'screen-wake-lock',
  'speaker-selection',
  'storage-access',
  'system-wake-lock',
  'window-management',
  'xr-spatial-tracking',
] as const;

/** Extra descriptor members some engines require for a name. */
const DESCRIPTORS: Readonly<Record<string, Record<string, unknown>>> = {
  push: { userVisibleOnly: true },
  midi: { sysex: false },
};

export interface PermissionEntry {
  readonly name: string;
  /** granted | denied | prompt, or null when the query failed. */
  readonly state: string | null;
  /** The query's error exactly as thrown (unknown names differ by engine). */
  readonly error: SignalError | null;
}

/** Raw permission states (registry: env.permissions, catalog B6). */
export interface PermissionsRaw {
  readonly entries: PermissionEntry[];
  /** `Notification.permission` (window only); compare with the notifications entry (E5). */
  readonly notificationPermission: string | null;
}

export const permissionsCollector: Collector<PermissionsRaw> = {
  id: 'env.permissions',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 1500,
  params: { names: [...NAMES], descriptors: DESCRIPTORS },
  supports: (env) =>
    typeof readProp(readProp(readProp(env.global, 'navigator'), 'permissions'), 'query') ===
    'function',
  async collect({ env }) {
    const permissions = readProp(readProp(env.global, 'navigator'), 'permissions');
    const query = readProp(permissions, 'query') as (d: object) => Promise<PermissionStatus>;
    const entries = await Promise.all(
      NAMES.map(async (name): Promise<PermissionEntry> => {
        const result = await settle(
          Promise.resolve().then(() =>
            query.call(permissions, { name, ...(DESCRIPTORS[name] ?? {}) }),
          ),
          1000,
          `permissions.query(${name})`,
        );
        return result.ok
          ? { name, state: asString(readProp(result.value, 'state')), error: null }
          : { name, state: null, error: result.error };
      }),
    );
    return {
      entries,
      notificationPermission: asString(
        readProp(readProp(env.global, 'Notification'), 'permission'),
      ),
    };
  },
};
