import { describe, expect, it, vi } from 'vitest';
import { collect, collectAfterConsent } from '../../src/core/client.js';
import { PendingStore } from '../../src/core/pending.js';
import type { Collector } from '../../src/core/types.js';

// `NunchiOptions.signal`: a visitor who deletes the visit, or takes back their consent, stops the
// run. Nothing is sent from then on: not by the requests under way, a retry, the pagehide beacon,
// or a later page of the tab.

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

function page() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const beacons: string[] = [];
  const scope = {
    location: { href: 'https://lab.example/', origin: 'https://lab.example', pathname: '/' },
    navigator: {
      userAgent: 'UA',
      platform: 'Linux x86_64',
      languages: ['en-US'],
      hardwareConcurrency: 4,
      sendBeacon: (url: string) => {
        beacons.push(url);
        return true;
      },
    },
    screen: { width: 1280, height: 800, colorDepth: 24 },
    devicePixelRatio: 1,
    Intl,
    sessionStorage: new MemoryStorage(),
    localStorage: new MemoryStorage(),
    CompressionStream: globalThis.CompressionStream,
    addEventListener(type: string, fn: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
  };
  const kept = () =>
    [...scope.sessionStorage.map.keys()].filter((key) => key.startsWith('nunchi:pending:'));
  return { scope, beacons, kept };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const PLAN = {
  planVersion: 1,
  planId: 'p_0123456789abcdef',
  mode: 'full',
  reason: 'new-browser',
  collect: ['env.navigator'],
  issuedAt: '2026-12-02T00:00:00Z',
  expiresAt: '2026-12-02T00:05:00Z',
};

/** An API whose `/collect` answers with `answer`; `sent` lists the requests it saw. */
function api(answer: (init?: RequestInit) => Promise<Response> | Response) {
  const sent: string[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    sent.push(new URL(url).pathname);
    return url.endsWith('/plan') ? json(200, PLAN) : answer(init);
  };
  return { fetch, sent };
}

const collector = (read: () => Promise<unknown>): Collector => ({
  id: 'env.navigator',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 60_000,
  collect: read,
});

let pages = 0;
/** Options of a page of its own: the SDK keeps state per session and nonce. */
function options(read: () => Promise<unknown> = async () => ({ userAgent: 'UA' })) {
  pages += 1;
  const controller = new AbortController();
  return {
    controller,
    base: {
      endpoint: '/api',
      sid: `s_stop${pages}`,
      nonce: `n_stop${pages}`,
      collectors: [collector(read)],
      contexts: false as const,
      signal: controller.signal,
    },
  };
}

const STORED = () => json(200, { status: 'stored', payloadId: 'x', nonce: 'n_next' });

describe('a run stopped by its signal', () => {
  it('sends nothing at all when it was stopped before it started', async () => {
    const { scope } = page();
    const { fetch, sent } = api(STORED);
    const { controller, base } = options();
    controller.abort();
    expect((await collect({ ...base, scope, fetch })).status).toBe('stopped');
    expect((await collectAfterConsent({ ...base, scope, fetch })).status).toBe('stopped');
    expect(sent).toEqual([]);
  });

  it('sends no payload when it is stopped while the collectors run', async () => {
    const { scope, beacons, kept } = page();
    const { fetch, sent } = api(STORED);
    let finish: (value: unknown) => void = () => undefined;
    const read = vi.fn(() => new Promise<unknown>((resolve) => (finish = resolve)));
    const { controller, base } = options(read);
    const run = collect({ ...base, scope, fetch });
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    controller.abort();
    finish({ userAgent: 'UA' });
    expect((await run).status).toBe('stopped');
    scope.dispatch('pagehide');
    expect(sent).toEqual(['/api/plan']);
    expect(beacons).toEqual([]);
    expect(kept()).toEqual([]);
  });

  it('starts no further collector once it is stopped', async () => {
    const { scope } = page();
    const { controller, base } = options();
    const read = vi.fn(async () => ({}));
    const fetch = async () => {
      controller.abort(); // as the plan arrives
      return json(200, PLAN);
    };
    await collect({ ...base, scope, fetch, collectors: [collector(read)] });
    expect(read).not.toHaveBeenCalled();
  });

  it('aborts a payload that is on its way, and keeps it for no later page', async () => {
    const { scope, beacons, kept } = page();
    const { fetch, sent } = api(
      (init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const { controller, base } = options();
    const run = collect({ ...base, scope, fetch });
    await vi.waitFor(() => expect(sent).toContain('/api/collect'));
    expect(kept()).toHaveLength(1);
    controller.abort();
    expect((await run).status).toBe('stopped');
    scope.dispatch('pagehide');
    expect(sent.filter((path) => path === '/api/collect')).toHaveLength(1);
    expect(beacons).toEqual([]);
    expect(kept()).toEqual([]);
  });

  it('sends no beacon and no retry when it is stopped between two tries', async () => {
    const { scope, beacons, kept } = page();
    const { fetch, sent } = api(() => json(503, {}, { 'Retry-After': '30' }));
    const { controller, base } = options();
    const run = collect({ ...base, scope, fetch });
    await vi.waitFor(() => expect(sent).toContain('/api/collect'));
    // The sender waits 30 s now; stopped, it ends at once.
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    expect((await run).status).toBe('stopped');
    scope.dispatch('pagehide');
    expect(sent.filter((path) => path === '/api/collect')).toHaveLength(1);
    expect(beacons).toEqual([]);
    expect(kept()).toEqual([]);
  });

  it('drops an unacknowledged payload when it is stopped after the run', async () => {
    const { scope, beacons, kept } = page();
    const { fetch } = api(() => {
      throw new TypeError('Failed to fetch');
    });
    const { controller, base } = options();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let status = '';
      const run = collect({ ...base, scope, fetch }).then((outcome) => {
        status = outcome.status;
      });
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        expect(status).toBe('unacknowledged');
      });
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect(kept()).toHaveLength(1);
    controller.abort();
    scope.dispatch('pagehide');
    expect(beacons).toEqual([]);
    expect(kept()).toEqual([]);
  });

  it('drops what earlier pages of the tab could not deliver', async () => {
    const { scope, kept } = page();
    const { controller, base } = options();
    const earlier = PendingStore.start(scope, base.sid, 'main', {
      payloadVersion: 1,
      sid: base.sid,
      nonce: 'n_earlier',
      mode: 'full',
      envDigest: 'a'.repeat(64),
      sdk: { version: '0.0.0', buildHash: 'dev' },
      registryVersion: '0.3.0',
      startedAt: '2026-12-02T09:15:00.000Z',
      signals: [],
    });
    // Held back for a later page: no page sends it now.
    earlier.holdUntil(Date.now() + 60_000);
    earlier.release();
    const { fetch } = api(STORED);
    expect((await collect({ ...base, scope, fetch })).status).toBe('sent');
    expect(kept()).toHaveLength(1);
    controller.abort();
    expect(kept()).toEqual([]);
  });

  it('is no different from a run without a signal while nothing stops it', async () => {
    const { scope } = page();
    const { fetch, sent } = api(STORED);
    const { base } = options();
    expect((await collect({ ...base, scope, fetch })).status).toBe('sent');
    expect(sent).toEqual(['/api/plan', '/api/collect']);
  });
});
