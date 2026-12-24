import { finiteOrNull, settle } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';
import { sha256Hex } from '../_shared/sha256.js';

const CALL_TIMEOUT_MS = 5_000;

/** Prefix of the hashed message: names the scheme, so a later change gets a new prefix. */
export const PUSH_ENDPOINT_HASH_PREFIX = 'nunchi/storage.push-endpoint/v1';

/**
 * SHA-256 (lowercase hex) of `prefix \n page origin \n endpoint`, UTF-8. The endpoint is a
 * capability, not just an identifier: anyone who knows it can send pushes to that browser. So it
 * never leaves the page as is (ADR 0008, an exception to ADR 0002). Equal endpoints on one site
 * still give equal hashes; the page origin keys the hash, so it does not match across sites.
 */
export function endpointHash(pageOrigin: string, endpoint: string): Promise<string> {
  const bytes = new TextEncoder().encode(
    `${PUSH_ENDPOINT_HASH_PREFIX}\n${pageOrigin}\n${endpoint}`,
  );
  return sha256Hex(bytes as Uint8Array<ArrayBuffer>);
}

/** Origin of the push service that issued the endpoint, such as https://fcm.googleapis.com. */
function pushServiceOf(endpoint: string): string | null {
  try {
    const origin = new URL(endpoint).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Push subscriptions the page already has (registry: storage.push-endpoint, catalog S4). T3: it
 * runs only after the visitor granted `notifications` in the consent UI. It reads the subscription
 * of each service worker registration of this origin and never subscribes: a new subscription
 * would connect the browser to its push service and leave state behind the page, so the page that
 * wants an endpoint subscribes itself, with its own key, and this collector reads it. The
 * endpoint itself never leaves the page: only its push service and a site-keyed hash
 * (`endpointHash`).
 */
export interface PushEndpointRaw {
  /** One entry per service worker registration of the origin, in the order the browser lists them. */
  readonly registrations: Array<{
    readonly scope: string | null;
    /** Origin of the endpoint URL (the push service); null without a subscription. */
    readonly pushService: string | null;
    /**
     * `endpointHash(page origin, endpoint)`: equal for the same subscription on the same site,
     * never the endpoint itself; null without a subscription.
     */
    readonly endpointSha256: string | null;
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
    const origin = readProp(readProp(env.global, 'location'), 'origin');
    const pageOrigin = typeof origin === 'string' ? origin : 'null';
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
        const known = typeof endpoint === 'string' && endpoint !== '';
        return {
          scope: typeof scope === 'string' ? scope : null,
          pushService: known ? pushServiceOf(endpoint) : null,
          endpointSha256: known ? await endpointHash(pageOrigin, endpoint) : null,
          expirationTime: finiteOrNull(readProp(subscription, 'expirationTime')),
        };
      }),
    );
    return { registrations, supportedContentEncodings, errors };
  },
};
