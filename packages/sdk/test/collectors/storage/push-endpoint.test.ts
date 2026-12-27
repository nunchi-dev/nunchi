import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  endpointHash,
  PUSH_ENDPOINT_HASH_PREFIX,
  pushEndpointCollector,
} from '../../../src/collectors/storage/push-endpoint.js';
import { skipReason } from '../../../src/core/runner.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc:def';
const PAGE = 'https://example.test';
const expectedHash = (origin: string, endpoint: string) =>
  createHash('sha256')
    .update(`${PUSH_ENDPOINT_HASH_PREFIX}\n${origin}\n${endpoint}`, 'utf8')
    .digest('hex');

function registration(scope: string, subscription: unknown, subscribed: string[]) {
  return {
    scope,
    pushManager: {
      getSubscription: async () => subscription,
      subscribe: async () => {
        subscribed.push(scope);
        return subscription;
      },
    },
  };
}

describe('storage.push-endpoint', () => {
  it('never runs without the notifications consent', () => {
    const base = (grantedPermissions: string[]) => ({
      env: fakeEnvironment({ navigator: { serviceWorker: { getRegistrations: async () => [] } } }),
      context: 'window' as const,
      consentTier: 'T3' as const,
      grantedPermissions,
    });
    expect(
      skipReason(pushEndpointCollector, { ...base(['notifications']), consentTier: 'T2' }),
    ).toBe('consent');
    expect(skipReason(pushEndpointCollector, base([]))).toBe('permission');
    expect(skipReason(pushEndpointCollector, base(['notifications']))).toBeNull();
  });

  it('reads the subscription of each registration and never subscribes', async () => {
    const subscribed: string[] = [];
    const raw = await pushEndpointCollector.collect(
      fakeContext({
        location: { origin: PAGE },
        PushManager: { supportedContentEncodings: ['aes128gcm', 'aesgcm'] },
        navigator: {
          serviceWorker: {
            getRegistrations: async () => [
              registration(
                'https://example.test/',
                { endpoint: ENDPOINT, expirationTime: null },
                subscribed,
              ),
              registration('https://example.test/app/', null, subscribed),
            ],
          },
        },
      }),
    );
    expect(raw).toEqual({
      registrations: [
        {
          scope: 'https://example.test/',
          pushService: 'https://fcm.googleapis.com',
          endpointSha256: expectedHash(PAGE, ENDPOINT),
          expirationTime: null,
        },
        {
          scope: 'https://example.test/app/',
          pushService: null,
          endpointSha256: null,
          expirationTime: null,
        },
      ],
      supportedContentEncodings: ['aes128gcm', 'aesgcm'],
      errors: {},
    });
    expect(JSON.stringify(raw)).not.toContain('abc:def');
    expect(subscribed).toEqual([]);
  });

  it('keys the endpoint hash by the page origin', async () => {
    const here = await endpointHash(PAGE, ENDPOINT);
    expect(here).toBe(expectedHash(PAGE, ENDPOINT));
    expect(here).toMatch(/^[0-9a-f]{64}$/);
    expect(await endpointHash(PAGE, ENDPOINT)).toBe(here);
    expect(await endpointHash('https://other.test', ENDPOINT)).not.toBe(here);
    expect(await endpointHash(PAGE, `${ENDPOINT}x`)).not.toBe(here);
  });

  it('records the failing calls and keeps the rest', async () => {
    const broken = {
      scope: 'https://example.test/',
      pushManager: {
        getSubscription: async () => {
          throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
        },
      },
    };
    const raw = await pushEndpointCollector.collect(
      fakeContext({
        navigator: { serviceWorker: { getRegistrations: async () => [broken, { scope: 'x' }] } },
      }),
    );
    expect(raw.registrations).toEqual([
      {
        scope: 'https://example.test/',
        pushService: null,
        endpointSha256: null,
        expirationTime: null,
      },
      { scope: 'x', pushService: null, endpointSha256: null, expirationTime: null },
    ]);
    expect(raw.errors['getSubscription[0]']).toMatchObject({ name: 'NotAllowedError' });
    expect(raw.supportedContentEncodings).toBeNull();

    const unlisted = await pushEndpointCollector.collect(
      fakeContext({
        navigator: {
          serviceWorker: {
            getRegistrations: async () => {
              throw Object.assign(new Error('insecure'), { name: 'SecurityError' });
            },
          },
        },
      }),
    );
    expect(unlisted.registrations).toBeNull();
    expect(unlisted.errors.getRegistrations).toMatchObject({ name: 'SecurityError' });
  });
});
