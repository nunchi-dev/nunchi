import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollectPayload } from '../../src/core/payload.js';
import {
  MAX_ATTEMPTS,
  MAX_KEPT_PAYLOAD_CHARS,
  MAX_KEPT_PAYLOADS,
  MAX_KEPT_TOTAL_CHARS,
  MAX_MOVE_TRIES,
  PendingStore,
} from '../../src/core/pending.js';
import { parsePlan, requestPlan } from '../../src/core/plan.js';
import { requestSession } from '../../src/core/session.js';
import {
  encodeBody,
  endpointUrl,
  fetchTimeoutFor,
  KEEPALIVE_MAX_BYTES,
  PayloadSender,
  PayloadTooLargeError,
  sendWithFetch,
  toBase64,
} from '../../src/core/transport.js';

class MemoryStorage {
  readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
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

/** A window-like scope with event listeners, storage, location and an optional sendBeacon. */
function fakeScope(beacons: Array<{ url: string; body: Blob }> | null = []) {
  const listeners = new Map<string, Set<() => void>>();
  return {
    location: {
      href: 'https://lab.example/page?q=1',
      origin: 'https://lab.example',
      pathname: '/page',
    },
    sessionStorage: new MemoryStorage(),
    CompressionStream: globalThis.CompressionStream,
    navigator:
      beacons === null
        ? {}
        : {
            sendBeacon(url: string, body: Blob) {
              beacons.push({ url, body });
              return true;
            },
          },
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

const PLAN = {
  planVersion: 1,
  planId: 'p_7d1e0c4b9a2f5e83',
  mode: 'delta',
  reason: 'stale',
  collect: ['env.navigator'],
  issuedAt: '2026-12-02T09:14:59.900Z',
  expiresAt: '2026-12-02T09:19:59.900Z',
  lockTtlMs: 15000,
};

function payload(overrides: Partial<CollectPayload> = {}): Omit<CollectPayload, 'attempt'> {
  return {
    payloadVersion: 1,
    sid: 's_8f2c41d0a7e94b1c',
    nonce: 'n_3b7e19c25d4f8a60',
    payloadId: '0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b',
    mode: 'full',
    envDigest: 'a'.repeat(64),
    sdk: { version: '0.0.0', buildHash: 'dev' },
    registryVersion: '0.2.0',
    startedAt: '2026-12-02T09:15:00.000Z',
    signals: [],
    ...overrides,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('collection plan', () => {
  it('accepts the schema example and rejects malformed plans', () => {
    expect(parsePlan(PLAN)).toEqual(PLAN);
    expect(parsePlan({ ...PLAN, mode: 'everything' })).toBeNull();
    expect(parsePlan({ ...PLAN, collect: ['Not An Id'] })).toBeNull();
    expect(parsePlan({ ...PLAN, planVersion: 2 })).toBeNull();
    expect(parsePlan({ ...PLAN, lockTtlMs: 5 })).toBeNull();
    expect(parsePlan(null)).toBeNull();
  });

  it('posts the plan request and returns the plan', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json(200, PLAN));
    const request = { planRequestVersion: 1, sid: 's_1234567890' } as never;
    const plan = await requestPlan({ url: 'https://lab.example/nunchi/plan', request, fetch });
    expect(plan?.planId).toBe(PLAN.planId);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe('https://lab.example/nunchi/plan');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(request);
  });

  it('gives up after the timeout, on errors and on invalid answers', async () => {
    const request = {} as never;
    const never = () => new Promise<Response>(() => {});
    const started = Date.now();
    expect(await requestPlan({ url: 'x', request, fetch: never, timeoutMs: 50 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    const failing = async () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await requestPlan({ url: 'x', request, fetch: failing })).toBeNull();
    expect(await requestPlan({ url: 'x', request, fetch: async () => json(500, {}) })).toBeNull();
    expect(
      await requestPlan({ url: 'x', request, fetch: async () => json(200, { a: 1 }) }),
    ).toBeNull();
    expect(await requestPlan({ url: 'x', request, fetch: undefined })).toBeNull();
  });
});

describe('PendingStore', () => {
  const body = (overrides: Partial<CollectPayload> = {}) => payload(overrides);

  it('gives every new payload its own id and counts its attempts', () => {
    const scope = { sessionStorage: new MemoryStorage() };
    const first = PendingStore.start(scope, 'sid', 'main', body());
    const second = PendingStore.start(scope, 'sid', 'main', body({ mode: 'heartbeat' }));
    // A re-collected payload is a different payload: ingest would drop it under an old id.
    expect(second.payloadId).not.toBe(first.payloadId);
    expect(first.payload.payloadId).toBe(first.payloadId);
    expect(first.nextAttempt()).toBe(1);
    expect(first.nextAttempt()).toBe(2);
    first.acknowledge();
    second.acknowledge();
  });

  it('hands the payloads an earlier page left to the next page, unchanged and once', () => {
    const storage = new MemoryStorage();
    const page1 = PendingStore.start({ sessionStorage: storage }, 'sid', 'main', body());
    page1.nextAttempt();
    page1.release(); // the page is gone; its sessionStorage stays with the tab
    const left = PendingStore.left({ sessionStorage: storage });
    expect(left.map((pending) => pending.payloadId)).toEqual([page1.payloadId]);
    expect(left[0]?.payload).toEqual(page1.payload);
    expect(left[0]?.kind).toBe('main');
    expect(left[0]?.nextAttempt()).toBe(2);
    // Now this page sends it: it is not handed out a second time.
    expect(PendingStore.left({ sessionStorage: storage })).toEqual([]);
    left[0]?.acknowledge();
    expect(storage.map.size).toBe(0);
  });

  it('hands out the payloads of every session, also one the next page no longer runs in', () => {
    // Review finding sdk-core-r3-1: after a full session was replaced, the next page has the new
    // sid, and the payloads kept under the old one were never found again.
    const storage = new MemoryStorage();
    const old = PendingStore.start({ sessionStorage: storage }, 's_old', 'interaction', body());
    old.markSessionFull();
    old.release();
    const left = PendingStore.left({ sessionStorage: storage });
    expect(left.map((pending) => [pending.payloadId, pending.kind, pending.sessionFull])).toEqual([
      [old.payloadId, 'interaction', true],
    ]);
    left[0]?.acknowledge();
  });

  it('drops a payload of a full session after MAX_MOVE_TRIES pages found no new session', () => {
    const storage = new MemoryStorage();
    const kept = PendingStore.start({ sessionStorage: storage }, 's_old', 'main', body());
    kept.markSessionFull();
    for (let i = 0; i < MAX_MOVE_TRIES; i++) kept.countMoveTry();
    kept.release();
    expect(PendingStore.left({ sessionStorage: storage })).toEqual([]);
    expect(storage.map.size).toBe(0);
  });

  it('keeps no payload too large for the shared sessionStorage, but still sends it', () => {
    const storage = new MemoryStorage();
    const large = body({ signals: [], page: { path: 'x'.repeat(MAX_KEPT_PAYLOAD_CHARS) } });
    const pending = PendingStore.start({ sessionStorage: storage }, 'sid', 'main', large);
    expect(storage.map.size).toBe(0);
    expect(pending.nextAttempt()).toBe(1);
    pending.acknowledge();
  });

  // Review finding sdk-core-r6-1: payloads held for a long Retry-After use up no attempts, so
  // every page view of that hour could add one to the host page's sessionStorage.
  it('keeps at most MAX_KEPT_PAYLOADS payloads', () => {
    const storage = new MemoryStorage();
    storage.setItem('host', 'x'.repeat(MAX_KEPT_TOTAL_CHARS));
    const stores = Array.from({ length: MAX_KEPT_PAYLOADS + 1 }, () =>
      PendingStore.start({ sessionStorage: storage }, 'sid', 'main', body()),
    );
    expect(stores.map((pending) => pending.kept)).toEqual([
      ...Array(MAX_KEPT_PAYLOADS).fill(true),
      false,
    ]);
    // Those it keeps stay kept when they change, and one that goes makes room for another.
    stores[0]?.nextAttempt();
    expect(stores[0]?.kept).toBe(true);
    stores[0]?.acknowledge();
    const next = PendingStore.start({ sessionStorage: storage }, 'sid', 'main', body());
    expect(next.kept).toBe(true);
    for (const pending of [...stores, next]) pending.acknowledge();
  });

  it('keeps at most MAX_KEPT_TOTAL_CHARS of payloads', () => {
    const storage = new MemoryStorage();
    const large = body({ page: { path: 'x'.repeat(MAX_KEPT_PAYLOAD_CHARS * 0.9) } });
    const stores = Array.from({ length: 6 }, () =>
      PendingStore.start({ sessionStorage: storage }, 'sid', 'main', large),
    );
    expect(stores.map((pending) => pending.kept)).toEqual([true, true, true, true, false, false]);
    for (const pending of stores) pending.acknowledge();
  });

  it('gives up after the attempt cap', () => {
    const pending = PendingStore.start({ sessionStorage: new MemoryStorage() }, 'sid', 'x', body());
    for (let i = 1; i <= MAX_ATTEMPTS; i++) expect(pending.nextAttempt()).toBe(i);
    expect(pending.nextAttempt()).toBeNull();
    pending.acknowledge();
  });

  it('works without sessionStorage', () => {
    const pending = PendingStore.start({}, 'sid', 'main', body());
    expect(pending.nextAttempt()).toBe(1);
    expect(pending.load().payloadId).toBe(pending.payloadId);
    expect(PendingStore.left({})).toEqual([]);
    pending.acknowledge();
  });
});

describe('encoding', () => {
  it('gzips the JSON body when CompressionStream exists', async () => {
    const body = await encodeBody(payload() as CollectPayload);
    expect(body.gzip).toBe(true);
    expect(JSON.parse(gunzipSync(body.bytes).toString('utf8'))).toEqual(payload());
  });

  it('sends plain JSON without CompressionStream or when asked to', async () => {
    const plain = await encodeBody(payload() as CollectPayload, {});
    expect(plain.gzip).toBe(false);
    expect(JSON.parse(new TextDecoder().decode(plain.bytes))).toEqual(payload());
    expect((await encodeBody(payload() as CollectPayload, globalThis, false)).gzip).toBe(false);
  });

  it('rejects bodies above the limits', async () => {
    const huge = payload({ nonce: 'x'.repeat(17 * 1024 * 1024) }) as CollectPayload;
    await expect(encodeBody(huge, {})).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it('encodes base64 for inline blobs', () => {
    expect(toBase64(new Uint8Array([0, 1, 2, 250, 255]))).toBe(
      Buffer.from([0, 1, 2, 250, 255]).toString('base64'),
    );
  });

  it('builds endpoint URLs relative to the page', () => {
    const scope = { location: { href: 'https://lab.example/a/b' } };
    expect(endpointUrl('/nunchi', 'collect', scope)).toBe('https://lab.example/nunchi/collect');
    expect(endpointUrl('https://ingest.example/v1/', 'plan', scope)).toBe(
      'https://ingest.example/v1/plan',
    );
    expect(endpointUrl('/nunchi', 'collect', scope, { encoding: 'gzip' })).toBe(
      'https://lab.example/nunchi/collect?encoding=gzip',
    );
  });
});

describe('sendWithFetch', () => {
  const body = { bytes: new Uint8Array([123, 125]), gzip: false };

  it('reads stored, duplicate and retryable answers', async () => {
    expect(
      await sendWithFetch(async () => json(200, { status: 'stored' }), 'u', body),
    ).toMatchObject({ ok: true, duplicate: false });
    expect(
      await sendWithFetch(async () => json(200, { status: 'duplicate' }), 'u', body),
    ).toMatchObject({ ok: true, duplicate: true });
    expect(await sendWithFetch(async () => json(503, {}), 'u', body)).toMatchObject({
      ok: false,
      retryable: true,
    });
    expect(await sendWithFetch(async () => json(409, {}), 'u', body)).toMatchObject({
      ok: false,
      retryable: false,
    });
    const offline = async () => {
      throw new TypeError('offline');
    };
    expect(await sendWithFetch(offline, 'u', body)).toMatchObject({ status: 0, retryable: true });
  });

  it('marks gzip bodies and uses keepalive only within the quota', async () => {
    const calls: RequestInit[] = [];
    const fetch = async (_url: string, init?: RequestInit) => {
      calls.push(init ?? {});
      return json(200, { status: 'stored', nonce: 'n_next_nonce_01' });
    };
    const ack = await sendWithFetch(fetch, 'u', { bytes: new Uint8Array(10), gzip: true });
    expect(ack.nonce).toBe('n_next_nonce_01');
    await sendWithFetch(fetch, 'u', {
      bytes: new Uint8Array(KEEPALIVE_MAX_BYTES + 1),
      gzip: false,
    });
    expect(calls[0]?.keepalive).toBe(true);
    expect(((calls[0]?.headers ?? {}) as Record<string, string>)['Content-Encoding']).toBe('gzip');
    expect(calls[1]?.keepalive).toBe(false);
    expect(
      ((calls[1]?.headers ?? {}) as Record<string, string>)['Content-Encoding'],
    ).toBeUndefined();
  });
});

describe('PayloadSender', () => {
  async function decode(blob: Blob): Promise<CollectPayload> {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return JSON.parse(gunzipSync(bytes).toString('utf8')) as CollectPayload;
  }

  it('acknowledges, forgets the pending id and stops listening for pagehide', async () => {
    const scope = fakeScope();
    const pending = PendingStore.start(scope, 'sid', 'main', payload());
    const payloadId = pending.payloadId;
    const sent: CollectPayload[] = [];
    const fetch = async (_url: string, init?: RequestInit) => {
      sent.push(
        JSON.parse(gunzipSync(init?.body as Uint8Array).toString('utf8')) as CollectPayload,
      );
      return json(200, { status: 'stored' });
    };
    const sender = new PayloadSender({
      scope,
      endpoint: '/nunchi',
      fetch,
      pending,
    });
    const ack = await sender.send();
    expect(ack?.ok).toBe(true);
    expect(sent.map((p) => [p.payloadId, p.attempt])).toEqual([[payloadId, 1]]);
    expect(scope.sessionStorage.map.size).toBe(0);
    expect(scope.listenerCount('pagehide')).toBe(0);
  });

  it('keeps a payload that a full session refused, and sends it no beacon', async () => {
    // Review finding sdk-core-r3-1: a 413 session-full answer was settled like an acknowledgement,
    // so the payload was gone if no new session came back for it.
    const beacons: Array<{ url: string; body: Blob }> = [];
    const scope = fakeScope(beacons);
    const pending = PendingStore.start(scope, 'sid', 'main', payload());
    let calls = 0;
    const fetch = async () => {
      calls += 1;
      return json(413, { status: 413, code: 'session-full' });
    };
    const sender = new PayloadSender({ scope, endpoint: '/nunchi', fetch, pending });
    expect(await sender.send()).toMatchObject({ ok: false, status: 413, code: 'session-full' });
    expect(calls).toBe(1);
    expect(sender.acknowledged).toBe(false);
    const [kept] = [...scope.sessionStorage.map.values()].map((v) => JSON.parse(v));
    expect(kept).toMatchObject({ payloadId: pending.payloadId, sessionFull: true });
    scope.dispatch('pagehide');
    expect(scope.listenerCount('pagehide')).toBe(0);
    expect(beacons).toEqual([]);
  });

  it('retries with the same payloadId and the next attempt', async () => {
    const scope = fakeScope();
    const pending = PendingStore.start(scope, 'sid', 'main', payload());
    const payloadId = pending.payloadId;
    const attempts: number[] = [];
    let calls = 0;
    const fetch = async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(
        gunzipSync(init?.body as Uint8Array).toString('utf8'),
      ) as CollectPayload;
      expect(body.payloadId).toBe(payloadId);
      attempts.push(body.attempt ?? 0);
      calls += 1;
      return calls < 3 ? json(503, {}) : json(200, { status: 'stored' });
    };
    const sender = new PayloadSender({
      scope,
      endpoint: '/nunchi',
      fetch,
      pending,
      retryDelaysMs: [1, 1],
    });
    expect((await sender.send())?.ok).toBe(true);
    expect(attempts).toEqual([1, 2, 3]);
  });

  // Review finding contracts-sdk-r4-5: a 429 says when the rate limit lets the payload in, and
  // retries after 1 and 3 seconds all fell inside the same minute.
  describe('after a 429 or 503 with Retry-After', () => {
    afterEach(() => vi.useRealTimers());

    function limited(
      status: number,
      retryAfter: string,
      beacons: Array<{ url: string; body: Blob }> = [],
    ) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const scope = fakeScope(beacons);
      const pending = PendingStore.start(scope, 'sid', 'main', payload());
      let calls = 0;
      const fetch = async () => {
        calls += 1;
        return calls > 1
          ? json(200, { status: 'stored' })
          : new Response('{}', { status, headers: { 'Retry-After': retryAfter } });
      };
      const sender = new PayloadSender({
        scope,
        endpoint: '/nunchi',
        fetch,
        pending,
        compress: false,
      });
      return { scope, sent: sender.send(), calls: () => calls };
    }

    it.each([429, 503])('waits that long before it sends again (%i)', async (status) => {
      const { sent, calls } = limited(status, '60');
      await vi.advanceTimersByTimeAsync(59_000);
      expect(calls()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(calls()).toBe(2);
      expect((await sent)?.ok).toBe(true);
    });

    it('keeps its own delay when that is longer, or the header is not in seconds', async () => {
      for (const header of ['0', 'Thu, 10 Dec 2026 00:00:00 GMT']) {
        const { sent, calls } = limited(429, header);
        await vi.advanceTimersByTimeAsync(900);
        expect(calls()).toBe(1);
        await vi.advanceTimersByTimeAsync(101);
        expect((await sent)?.ok).toBe(true);
      }
    });

    it('leaves the payload to a later page when it is more than a minute', async () => {
      const { scope, sent, calls } = limited(429, '61');
      expect(await sent).toMatchObject({ ok: false, status: 429, retryAfterMs: 61_000 });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls()).toBe(1);
      expect(scope.sessionStorage.map.size).toBe(1);
    });

    // The server named the time: the pagehide beacon and the next page of the tab went out before.
    it('sends no beacon before that time, nor for a payload left to a later page', async () => {
      for (const header of ['30', '61']) {
        const beacons: Array<{ url: string; body: Blob }> = [];
        const { scope, sent, calls } = limited(429, header, beacons);
        await vi.advanceTimersByTimeAsync(100);
        expect(calls()).toBe(1);
        scope.dispatch('pagehide');
        expect(beacons).toEqual([]);
        await vi.advanceTimersByTimeAsync(30_000);
        await sent;
      }
    });

    it('holds the kept payload back from later pages until that time', async () => {
      const storage = new MemoryStorage();
      const keep = (payloadId: string, notBefore: number) =>
        storage.setItem(
          `nunchi:pending:sid:main:${payloadId}`,
          JSON.stringify({
            payloadId,
            attempt: 1,
            createdAt: 1,
            kind: 'main',
            payload: payload(),
            notBefore,
          }),
        );
      keep('held', Date.now() + 60_000);
      keep('due', Date.now() - 1);
      // Both are handed out, for the consent check; the caller sends only the one that is due.
      const held = PendingStore.left({ sessionStorage: storage }).map(
        (pending) => pending.notBefore > Date.now(),
      );
      expect(held).toEqual([true, false]);
      expect(storage.map.size).toBe(2);
      const { scope, sent } = limited(429, '3600');
      await sent;
      const [entry] = [...scope.sessionStorage.map.values()].map(
        (text) => JSON.parse(text) as { notBefore: number },
      );
      expect(entry?.notBefore).toBeGreaterThan(Date.now() + 3_500_000);
    });
  });

  it('sends the same payloadId with sendBeacon on pagehide while unacknowledged', async () => {
    const beacons: Array<{ url: string; body: Blob }> = [];
    const scope = fakeScope(beacons);
    const pending = PendingStore.start(scope, 'sid', 'main', payload());
    const payloadId = pending.payloadId;
    let release: (response: Response) => void = () => undefined;
    let fetches = 0;
    const fetch = () =>
      new Promise<Response>((resolve) => {
        fetches += 1;
        release = resolve;
      });
    const sender = new PayloadSender({
      scope,
      endpoint: '/nunchi',
      fetch,
      pending,
    });
    const sending = sender.send();
    expect(scope.listenerCount('pagehide')).toBe(1);
    // The sender encodes the beacon body before it calls fetch: the beacon is armed by then.
    await vi.waitFor(() => expect(fetches).toBe(1));
    scope.dispatch('pagehide');
    expect(beacons).toHaveLength(1);
    expect(beacons[0]?.url).toBe(
      'https://lab.example/nunchi/collect?transport=beacon&encoding=gzip',
    );
    const beaconPayload = await decode(beacons[0]?.body as Blob);
    expect(beaconPayload.payloadId).toBe(payloadId);
    expect(beaconPayload.attempt).toBe(2);
    release(json(200, { status: 'duplicate' }));
    expect((await sending)?.duplicate).toBe(true);
    scope.dispatch('pagehide');
    expect(beacons).toHaveLength(1);
  });

  it('stops after a non-retryable answer', async () => {
    const scope = fakeScope(null);
    const pending = PendingStore.start(scope, 'sid', 'main', payload());
    let calls = 0;
    const sender = new PayloadSender({
      scope,
      endpoint: '/nunchi',
      fetch: async () => {
        calls += 1;
        return json(413, {});
      },
      pending,
      retryDelaysMs: [1, 1],
    });
    expect((await sender.send())?.status).toBe(413);
    expect(calls).toBe(1);
    expect(sender.flushWithBeacon()).toBe(false);
  });

  it('arms the pagehide beacon with a prepared snapshot before anything is sent', async () => {
    const beacons: Array<{ url: string; body: Blob }> = [];
    const scope = fakeScope(beacons);
    const pending = PendingStore.start(scope, 'sid', 'interaction', payload({ mode: 'delta' }));
    const sender = new PayloadSender({ scope, endpoint: '/nunchi', fetch: undefined, pending });
    await sender.prepare();
    await sender.prepare(payload({ mode: 'delta', finishedAt: '2026-12-02T09:15:05.000Z' }));
    scope.dispatch('pagehide');
    expect(beacons).toHaveLength(1);
    const sent = await decode(beacons[0]?.body as Blob);
    expect(sent).toMatchObject({
      payloadId: pending.payloadId,
      finishedAt: '2026-12-02T09:15:05.000Z',
      attempt: 1,
    });
    expect(sender.beaconed).toBe(true);
    // The snapshot stays pending for a later page until an answer is read.
    expect(scope.sessionStorage.map.size).toBe(1);
    pending.acknowledge();
  });

  it('keeps the body a beacon carried: later snapshots under its payload id are dropped', async () => {
    // The server keeps the first body it receives under a payload id and answers a later one as a
    // duplicate, so a page that lives on after pagehide (back-forward cache) resends that body.
    const beacons: Array<{ url: string; body: Blob }> = [];
    const scope = fakeScope(beacons);
    const pending = PendingStore.start(scope, 'sid', 'interaction', payload({ mode: 'delta' }));
    const sender = new PayloadSender({ scope, endpoint: '/nunchi', fetch: undefined, pending });
    await sender.prepare(payload({ mode: 'delta', finishedAt: '2026-12-02T09:15:05.000Z' }));
    scope.dispatch('pagehide');
    await sender.prepare(payload({ mode: 'delta', finishedAt: '2026-12-02T09:15:09.000Z' }));
    await sender.prepare();
    scope.dispatch('pagehide');
    expect(beacons).toHaveLength(2);
    const sent = await Promise.all(beacons.map((b) => decode(b.body)));
    expect(sent.map((p) => [p.payloadId, p.finishedAt, p.attempt])).toEqual([
      [pending.payloadId, '2026-12-02T09:15:05.000Z', 1],
      [pending.payloadId, '2026-12-02T09:15:05.000Z', 2],
    ]);
    expect(pending.payload.finishedAt).toBe('2026-12-02T09:15:05.000Z');
    pending.acknowledge();
  });

  it('drops a snapshot that was still being encoded when the beacon went out', async () => {
    const beacons: Array<{ url: string; body: Blob }> = [];
    const scope = fakeScope(beacons);
    const first = '2026-12-02T09:15:05.000Z';
    const pending = PendingStore.start(
      scope,
      'sid',
      'interaction',
      payload({ mode: 'delta', finishedAt: first }),
    );
    const sender = new PayloadSender({ scope, endpoint: '/nunchi', fetch: undefined, pending });
    await sender.prepare();
    const later = sender.prepare(
      payload({ mode: 'delta', finishedAt: '2026-12-02T09:15:09.000Z' }),
    );
    scope.dispatch('pagehide');
    await later;
    expect(pending.payload.finishedAt).toBe(first);
    expect((await decode(beacons[0]?.body as Blob)).finishedAt).toBe(first);
    pending.acknowledge();
  });
});

describe('sendWithFetch timeout', () => {
  it('grows with the body, so a large payload on a slow uplink is not cut off', () => {
    // Review finding sdk-core-r2-2: a fixed 10 s limit aborted every upload of a 400 KB payload
    // at 30–50 KB/s.
    expect(fetchTimeoutFor(0)).toBe(10_000);
    expect(fetchTimeoutFor(400 * 1024)).toBe(60_000);
    expect(fetchTimeoutFor(16 * 1024 * 1024)).toBe(120_000);
  });

  it('gives up on a request that does not answer in time, as a retryable failure', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const never = (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      const body = { bytes: new Uint8Array([123, 125]), gzip: false };
      const answer = sendWithFetch(never, 'https://lab.example/nunchi/collect', body, 50);
      await vi.advanceTimersByTimeAsync(50);
      expect(await answer).toEqual({ ok: false, status: 0, duplicate: false, retryable: true });
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('POST /session', () => {
  // Review finding sdk-core-r4-1: a kept payload moves only into the session that replaced its
  // own, which the answer names in `replaced`.
  it('reads the sessions the new one replaced, and none when the answer names none', async () => {
    const answers: unknown[] = [
      { sid: 's_new_00000001', nonce: 'n_1', replaced: ['s_full_0000001', 7, 's_full_0000002'] },
      { sid: 's_new_00000002', nonce: 'n_2' },
    ];
    const fetch = async () => json(200, answers.shift());
    const url = 'https://lab.example/nunchi/session';
    expect(await requestSession({ url, fetch })).toEqual({
      sid: 's_new_00000001',
      nonce: 'n_1',
      replaced: ['s_full_0000001', 's_full_0000002'],
    });
    expect(await requestSession({ url, fetch })).toEqual({
      sid: 's_new_00000002',
      nonce: 'n_2',
      replaced: [],
    });
  });
});

describe('credentials', () => {
  // Review contracts-api-r3-1: ingest takes a payload whose nonce's probe window has closed only
  // with the session cookie, and a duplicate answer carries the follow-up nonce only with it. The
  // API may be served on another origin of the same site (demo-api.md), where `same-origin`
  // requests carried no cookie and the browser dropped the one `POST /session` set.
  it("sends the session, plan and collect requests with credentials, also a kept payload's resend", async () => {
    const seen: Array<[string, RequestCredentials | undefined]> = [];
    const fetch = async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      seen.push([path, init?.credentials]);
      if (path.endsWith('/session')) return json(200, { sid: 's_8f2c41d0a7e94b1c', nonce: 'n_1' });
      if (path.endsWith('/plan')) return json(200, PLAN);
      return json(200, { status: 'stored' });
    };
    const api = 'https://api.lab.example/nunchi';
    await requestSession({ url: `${api}/session`, fetch });
    await requestPlan({ url: `${api}/plan`, request: { planRequestVersion: 1 } as never, fetch });
    // A payload an earlier page of the tab left unacknowledged, sent again by this page.
    const scope = fakeScope();
    PendingStore.start(scope, 's_8f2c41d0a7e94b1c', 'main', payload()).release();
    const [kept] = PendingStore.left(scope);
    if (!kept) throw new Error('no kept payload');
    const ack = await new PayloadSender({ scope, endpoint: api, fetch, pending: kept }).send();
    expect(ack?.ok).toBe(true);
    expect(seen).toEqual([
      ['/nunchi/session', 'include'],
      ['/nunchi/plan', 'include'],
      ['/nunchi/collect', 'include'],
    ]);
  });
});
