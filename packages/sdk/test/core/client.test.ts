import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { collect } from '../../src/core/client.js';
import type { CollectPayload } from '../../src/core/payload.js';
import type { Collector } from '../../src/core/types.js';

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

function scope() {
  return {
    location: { href: 'https://lab.example/', origin: 'https://lab.example', pathname: '/' },
    navigator: {
      userAgent: 'UA',
      platform: 'Linux x86_64',
      languages: ['en-US'],
      hardwareConcurrency: 4,
    },
    screen: { width: 1280, height: 800, colorDepth: 24 },
    devicePixelRatio: 1,
    Intl,
    sessionStorage: new MemoryStorage(),
    localStorage: new MemoryStorage(),
    CompressionStream: globalThis.CompressionStream,
  };
}

const collectors: Collector[] = [
  {
    id: 'env.navigator',
    version: 1,
    tier: 'T1',
    stability: 'M',
    cost: 'cheap',
    contexts: ['window'],
    timeoutMs: 100,
    collect: async () => ({ userAgent: 'UA' }),
  },
  {
    id: 'env.intl',
    version: 1,
    tier: 'T1',
    stability: 'S',
    cost: 'cheap',
    contexts: ['window'],
    timeoutMs: 100,
    collect: async () => ({ timeZone: 'UTC' }),
  },
];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function server(planAnswer: (() => Promise<Response>) | Response | null) {
  const plans: unknown[] = [];
  const payloads: CollectPayload[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith('/plan')) {
      plans.push(JSON.parse(String(init?.body)));
      if (planAnswer === null) throw new TypeError('Failed to fetch');
      return typeof planAnswer === 'function' ? planAnswer() : planAnswer.clone();
    }
    const headers = init?.headers as Record<string, string>;
    const bytes = init?.body as Uint8Array;
    const text =
      headers['Content-Encoding'] === 'gzip'
        ? gunzipSync(bytes).toString('utf8')
        : new TextDecoder().decode(bytes);
    const payload = JSON.parse(text) as CollectPayload;
    payloads.push(payload);
    // A stored answer hands over the nonce for the page's next payload.
    return json(200, {
      status: 'stored',
      payloadId: payload.payloadId,
      nonce: `n_followup_${payloads.length}`,
    });
  };
  return { fetch, plans, payloads };
}

const plan = (mode: string, collect: string[], reason = 'new-browser') =>
  json(200, {
    planVersion: 1,
    planId: 'p_0123456789abcdef',
    mode,
    reason,
    collect,
    issuedAt: '2026-12-02T00:00:00Z',
    expiresAt: '2026-12-02T00:05:00Z',
  });

const base = { endpoint: '/nunchi', nonce: 'n_0123456789', collectors, contexts: false as const };

describe('collect()', () => {
  it('follows a full plan and posts one payload with the dedup envelope', async () => {
    const mock = server(plan('full', ['env.navigator', 'env.intl']));
    const outcome = await collect({
      ...base,
      sid: 's_full_000001',
      scope: scope(),
      fetch: mock.fetch,
    });
    expect(outcome.status).toBe('sent');
    expect(mock.plans).toHaveLength(1);
    expect(mock.plans[0]).toMatchObject({
      planRequestVersion: 1,
      sid: 's_full_000001',
      env: { userAgent: 'UA', screen: [1280, 800, 24] },
    });
    expect(mock.payloads).toHaveLength(1);
    const payload = mock.payloads[0] as CollectPayload;
    expect(payload).toMatchObject({
      payloadVersion: 1,
      sid: 's_full_000001',
      mode: 'full',
      planId: 'p_0123456789abcdef',
      attempt: 1,
      consentLevel: 'T1',
      page: { origin: 'https://lab.example', path: '/' },
    });
    expect(payload.payloadId).toBe(outcome.payloadId);
    expect(payload.payloadId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(payload.envDigest).toBe(outcome.envDigest);
    expect(payload.signals.map((s) => s.id)).toEqual(['env.navigator', 'env.intl']);
  });

  it('collects only the planned signals for a delta plan', async () => {
    const mock = server(plan('delta', ['env.intl'], 'stale'));
    await collect({ ...base, sid: 's_delta_00001', scope: scope(), fetch: mock.fetch });
    expect(mock.payloads[0]?.mode).toBe('delta');
    expect(mock.payloads[0]?.signals.map((s) => s.id)).toEqual(['env.intl']);
    expect(mock.payloads[0]?.skipped ?? []).toEqual([]);
  });

  it('sends a heartbeat without signals and nothing for a none plan', async () => {
    const heartbeat = server(plan('heartbeat', [], 'fresh'));
    await collect({ ...base, sid: 's_heart_00001', scope: scope(), fetch: heartbeat.fetch });
    expect(heartbeat.payloads[0]).toMatchObject({ mode: 'heartbeat', signals: [] });
    const none = server(plan('none', [], 'rate-limited'));
    const outcome = await collect({
      ...base,
      sid: 's_none_000001',
      scope: scope(),
      fetch: none.fetch,
    });
    expect(outcome.status).toBe('skipped');
    expect(none.payloads).toHaveLength(0);
  });

  it('falls back to full without a planId when the plan fails or times out', async () => {
    const failing = server(null);
    await collect({ ...base, sid: 's_fail_000001', scope: scope(), fetch: failing.fetch });
    expect(failing.payloads[0]?.mode).toBe('full');
    expect(failing.payloads[0]?.planId).toBeUndefined();
    const slow = server(() => new Promise<Response>(() => {}));
    const started = Date.now();
    await collect({
      ...base,
      sid: 's_slow_000001',
      scope: scope(),
      fetch: slow.fetch,
      planTimeoutMs: 100,
    });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(slow.payloads[0]?.planId).toBeUndefined();
  });

  it('shares one in-flight run between repeated calls on a page', async () => {
    const mock = server(plan('full', ['env.navigator']));
    const shared = scope();
    const options = { ...base, sid: 's_same_000001', scope: shared, fetch: mock.fetch };
    const [a, b] = await Promise.all([collect(options), collect(options)]);
    expect(a).toBe(b);
    expect(mock.payloads).toHaveLength(1);
  });

  it('remembers the plan it followed for the next request', async () => {
    const mock = server(plan('full', ['env.navigator']));
    const shared = scope();
    const options = { ...base, sid: 's_last_000001', scope: shared, fetch: mock.fetch };
    await collect(options);
    shared.localStorage.map.clear(); // drop the completion marker of the first run
    await collect(options);
    expect(mock.plans[1]).toMatchObject({ lastPlanId: 'p_0123456789abcdef' });
  });
});

describe('context runs', () => {
  // Review finding sdk-core-7: workers and iframes ran every registered collector the plan allowed,
  // not the caller's `collectors`.
  it('ask workers to run only the caller collectors that can run there', async () => {
    const requests: Array<{ ids: readonly string[] }> = [];
    class FakeWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      postMessage(req: { id: string; ids: readonly string[] }) {
        requests.push(req);
        queueMicrotask(() =>
          this.onmessage?.({
            data: { type: 'nunchi:report', id: req.id, report: { results: [], skipped: [] } },
          }),
        );
      }
      terminate() {}
    }
    // The registered env.navigator can run in a worker too; the caller did not ask for it.
    const inWorker: Collector = {
      id: 'env.intl',
      version: 1,
      tier: 'T1',
      stability: 'M',
      cost: 'cheap',
      contexts: ['window', 'worker'],
      timeoutMs: 100,
      collect: async () => ({ timeZone: 'UTC' }),
    };
    const mock = server(plan('full', ['env.navigator', 'env.intl']));
    await collect({
      ...base,
      sid: 's_contexts_001',
      collectors: [inWorker],
      contexts: { sharedWorker: false, serviceWorker: false, iframe: false, timeoutMs: 500 },
      scope: { ...scope(), Worker: FakeWorker },
      fetch: mock.fetch,
    });
    expect(requests.map((r) => r.ids)).toEqual([['env.intl']]);
  });
});
