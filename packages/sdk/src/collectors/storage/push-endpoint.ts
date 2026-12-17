import { finiteOrNull, settle } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

const CALL_TIMEOUT_MS = 5_000;

/**
 * Push subscriptions the page already has (registry: storage.push-endpoint, catalog S4). T3: it
 * runs only after the visitor granted `notifications` in the consent UI. It reads the subscription
 * of each service worker registration of this origin and never subscribes: a new subscription
 * would connect the browser to its push service and leave state behind the page, so the page that
 * wants an endpoint subscribes itself, with its own key, and this collector reads it.
 */
export interface PushEndpointRaw {
  /** One entry per service worker registration of the origin, in the order the browser lists them. */
  readonly registrations: Array<{
    readonly scope: string | null;
    /** The subscription's endpoint URL, unique to the browser profile; null without a subscription. */
    readonly endpoint: string | null;
    readonly expirationTime: number | null;
  }> | null;
  /** `PushManager.supportedContentEncodings`, such as ["aes128gcm", "aesgcm"]. */
  readonly supportedContentEncodings: string[] | null;
  /** API -> error of that call. */
  readonly errors: Record<string, SignalError>;
}

export const pushEndpointCollector: Collector<PushEndpointRaw> = {
  id: 'storage.push-endpoint',
  version: 1,
  tier: 'T3',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  requires: { secureContext: true, permission: ['notifications'] },
  timeoutMs: 15_000,
  supports: (env) =>
    typeof readProp(
      readProp(readProp(env.global, 'navigator'), 'serviceWorker'),
      'getRegistrations',
    ) === 'function',
  async collect({ env }) {
    const errors: Record<string, SignalError> = {};
    const encodings = readProp(readProp(env.global, 'PushManager'), 'supportedContentEncodings');
    const supportedContentEncodings = Array.isArray(encodings)
      ? encodings.filter((e): e is string => typeof e === 'string')
      : null;
    const container = readProp(readProp(env.global, 'navigator'), 'serviceWorker');
    const listed = await settle(
      Promise.resolve().then(() => (container as ServiceWorkerContainer).getRegistrations()),
      CALL_TIMEOUT_MS,
      'getRegistrations',
    );
    if (!listed.ok) {
      errors.getRegistrations = listed.error;
      return { registrations: null, supportedContentEncodings, errors };
    }
    const registrations = await Promise.all(
      (Array.isArray(listed.value) ? listed.value : []).map(async (registration, index) => {
        const scope = readProp(registration, 'scope');
        const pushManager = readProp(registration, 'pushManager');
        const read =
          typeof readProp(pushManager, 'getSubscription') === 'function'
            ? await settle(
                Promise.resolve().then(() => (pushManager as PushManager).getSubscription()),
                CALL_TIMEOUT_MS,
                `getSubscription[${index}]`,
              )
            : null;
        if (read && !read.ok) errors[`getSubscription[${index}]`] = read.error;
        const subscription = read?.ok ? read.value : null;
        const endpoint = readProp(subscription, 'endpoint');
        return {
          scope: typeof scope === 'string' ? scope : null,
          endpoint: typeof endpoint === 'string' ? endpoint : null,
          expirationTime: finiteOrNull(readProp(subscription, 'expirationTime')),
        };
      }),
    );
    return { registrations, supportedContentEncodings, errors };
  },
};
