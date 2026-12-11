import { describe, expect, it, vi } from 'vitest';
import { behaviorCollectors } from '../../src/collectors/behavior/index.js';
import { iceCollector } from '../../src/collectors/network/index.js';
import { collect, collectAfterConsent } from '../../src/core/client.js';
import { PendingStore } from '../../src/core/pending.js';
import { fetchUntil } from '../../src/core/stop.js';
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

  describe('of a payload that a full session refused', () => {
    /** Leaves one in the tab, as an earlier page would. */
    const leave = (scope: object, sid: string) => {
      const pending = PendingStore.start(scope, sid, 'main', {
        payloadVersion: 1,
        sid,
        nonce: 'n_earlier',
        mode: 'full',
        envDigest: 'a'.repeat(64),
        sdk: { version: '0.0.0', buildHash: 'dev' },
        registryVersion: '0.3.0',
        startedAt: '2026-12-02T09:15:00.000Z',
        signals: [],
      });
      pending.markSessionFull();
      pending.release();
    };

    it.each([
      ['is asked for a new session', () => new Promise<Response>(() => {})],
      ['waits to ask again', () => json(503, {})],
    ])('drops it at once while the server %s', async (_name, session) => {
      const { scope, kept } = page();
      const { controller, base } = options();
      leave(scope, 's_full');
      let asked = 0;
      const fetch = async (url: string) => {
        if (url.endsWith('/plan')) return json(200, PLAN);
        if (url.endsWith('/collect')) return STORED();
        asked += 1;
        return session();
      };
      const run = collect({ ...base, scope, fetch });
      await vi.waitFor(() => expect(asked).toBe(1));
      expect(kept()).toHaveLength(1);
      controller.abort();
      expect(kept()).toEqual([]);
      await run;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(kept()).toEqual([]);
      expect(asked).toBe(1);
    });

    it("drops this page's own, and does not wait for the server any longer", async () => {
      const { scope, kept } = page();
      const { controller, base } = options();
      let asked = 0;
      const fetch = async (url: string) => {
        if (url.endsWith('/plan')) return json(200, PLAN);
        if (url.endsWith('/collect')) return json(413, { status: 413, code: 'session-full' });
        asked += 1;
        return json(503, {});
      };
      const run = collect({ ...base, scope, fetch });
      await vi.waitFor(() => expect(asked).toBe(1));
      const at = Date.now();
      controller.abort();
      expect(kept()).toEqual([]);
      expect((await run).status).toBe('stopped');
      expect(Date.now() - at).toBeLessThan(500);
      expect(kept()).toEqual([]);
    });
  });

  it('keeps nothing again that a sender still records', () => {
    const { scope, kept } = page();
    const pending = PendingStore.start(scope, 's_gone', 'main', {} as never);
    pending.discard();
    pending.countMoveTry();
    pending.holdUntil(Date.now() + 1000);
    pending.nextAttempt();
    pending.markSessionFull();
    expect(kept()).toEqual([]);
  });

  describe('of a collector under way', () => {
    it('aborts it, cleans it up and does not wait for it', async () => {
      const { scope } = page();
      const { fetch } = api(STORED);
      const { controller, base } = options();
      const cleanup = vi.fn(async () => {});
      let aborted = false;
      const started = vi.fn();
      const endless: Collector = {
        ...collector(async () => undefined),
        collect: ({ signal }) => {
          started();
          signal.addEventListener('abort', () => {
            aborted = true;
          });
          return new Promise(() => {});
        },
        cleanup,
      };
      const run = collect({ ...base, scope, fetch, collectors: [endless] });
      await vi.waitFor(() => expect(started).toHaveBeenCalled());
      controller.abort();
      expect(aborted).toBe(true);
      expect((await run).status).toBe('stopped');
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalled());
    });

    it('closes the worker that others run in', async () => {
      const { scope } = page();
      const { fetch } = api(STORED);
      const { controller, base } = options();
      const workers: { terminated: boolean }[] = [];
      class Worker {
        terminated = false;
        constructor() {
          workers.push(this);
        }
        postMessage() {}
        terminate() {
          this.terminated = true;
        }
      }
      const run = collect({
        ...base,
        scope: Object.assign(scope, { Worker }),
        fetch,
        collectors: [{ ...collector(async () => ({})), contexts: ['window', 'worker'] }],
        contexts: { sharedWorker: false, serviceWorker: false, iframe: false },
      });
      await vi.waitFor(() => expect(workers).toHaveLength(1));
      controller.abort();
      await run;
      await vi.waitFor(() => expect(workers[0]?.terminated).toBe(true), { timeout: 500 });
    });

    it('closes the peer connection of media.ice at once', async () => {
      const closed = vi.fn();
      const { scope } = page();
      class RTCPeerConnection {
        iceGatheringState = 'gathering';
        createDataChannel() {}
        async createOffer() {
          return {};
        }
        async setLocalDescription() {}
        close() {
          closed();
        }
      }
      const iceServers = [{ urls: ['stun:127.0.0.1:34781'] }];
      const plan = { ...PLAN, collect: ['media.ice'], probes: { iceServers } };
      const { controller, base } = options();
      const opened = vi.spyOn(RTCPeerConnection.prototype, 'setLocalDescription');
      const run = collect({
        ...base,
        scope: Object.assign(scope, { RTCPeerConnection }),
        fetch: async () => json(200, plan),
        collectors: [iceCollector],
      });
      await vi.waitFor(() => expect(opened).toHaveBeenCalled());
      expect(closed).not.toHaveBeenCalled();
      const at = Date.now();
      controller.abort();
      await run;
      await vi.waitFor(() => expect(closed).toHaveBeenCalled());
      expect(Date.now() - at).toBeLessThan(500);
    });
  });

  it('stops what watches the interaction and forgets what it saw', async () => {
    const { scope } = page();
    const plan = { ...PLAN, collect: ['behavior.keystroke-timing'] };
    const bodies: string[] = [];
    let payloads = 0;
    const fetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/plan')) return json(200, plan);
      payloads += 1;
      bodies.push(await new Response(init?.body as BodyInit).text());
      return json(200, { status: 'stored', payloadId: 'x', nonce: `n_follow${payloads}` });
    };
    const keys = behaviorCollectors.filter(({ id }) => id === 'behavior.keystroke-timing');
    const type = (text: string) => {
      for (const letter of text)
        scope.dispatch('keydown', {
          type: 'keydown',
          code: `Key${letter}`,
          isTrusted: true,
          timeStamp: 1,
          // An ordinary field: the recorder leaves secret ones out.
          composedPath: () => [{ tagName: 'TEXTAREA', nodeType: 1, getAttribute: () => null }],
        });
    };
    const start = () => {
      const { controller, base } = options();
      return {
        controller,
        run: collect({
          ...base,
          scope,
          fetch,
          collectors: keys,
          consentTier: 'T2',
          interaction: { windowMs: 20 },
        }),
      };
    };
    const { recorderFor } = await import('../../src/collectors/behavior/index.js');
    const first = start();
    expect((await first.run).status).toBe('sent');
    type('ABC');
    const recorder = recorderFor(scope);
    expect(recorder.running).toBe(true);
    expect(recorder.keys.length).toBe(3);
    first.controller.abort();
    // Consent is withdrawn: nothing is recorded any more, and what was is gone.
    expect(recorder.running).toBe(false);
    type('DEF');
    expect(recorderFor(scope)).not.toBe(recorder);
    expect(recorderFor(scope).keys.length).toBe(0);
  });

  describe('that several calls share', () => {
    const held = () => {
      let finish: () => void = () => undefined;
      const read = vi.fn(
        () =>
          new Promise<unknown>((resolve) => {
            finish = () => resolve({});
          }),
      );
      return { read, finish: () => finish() };
    };

    it.each([
      ['while it runs', false],
      ['when it joins', true],
    ])('ends with the signal of any of them, %s', async (_name, before) => {
      const { scope } = page();
      const { fetch, sent } = api(STORED);
      const { read, finish } = held();
      const { base } = options(read);
      const { signal: _signal, ...unstoppable } = base;
      const first = collect({ ...unstoppable, scope, fetch });
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      const late = new AbortController();
      if (before) late.abort();
      const second = collect({ ...unstoppable, scope, fetch, signal: late.signal });
      late.abort();
      finish();
      expect((await first).status).toBe('stopped');
      expect((await second).status).toBe('stopped');
      expect(sent).toEqual(['/api/plan']);
    });

    it('does not pass its end on to a call that comes after it', async () => {
      const { scope } = page();
      const { fetch, sent } = api(STORED);
      const { read, finish } = held();
      const { controller, base } = options(read);
      const first = collect({ ...base, scope, fetch });
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      controller.abort();
      // The same page, session and nonce, which nothing was sent with: a component that mounts
      // again, say.
      const second = collect({ ...base, scope, fetch, signal: new AbortController().signal });
      expect((await first).status).toBe('stopped');
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2), { timeout: 4000 });
      expect(collect({ ...base, scope, fetch, signal: new AbortController().signal })).toBe(second);
      finish();
      expect((await second).status).toBe('sent');
      expect(sent).toEqual(['/api/plan', '/api/plan', '/api/collect']);
    });
  });

  describe("leaves the page's nonce to the next run when nothing was sent with it", () => {
    /** An API that answers every payload with the next nonce, and lists the nonces it got. */
    function ingest(collect: string[]) {
      const nonces: string[] = [];
      const fetch = async (url: string, init?: RequestInit) => {
        if (url.endsWith('/plan')) return json(200, { ...PLAN, collect });
        const stream = new Response(init?.body as BodyInit).body as ReadableStream;
        const plain = stream.pipeThrough(new DecompressionStream('gzip'));
        const { nonce } = (await new Response(plain).json()) as { nonce: string };
        nonces.push(nonce);
        return json(200, { status: 'stored', payloadId: 'x', nonce: `n_after_${nonce}` });
      };
      return { fetch, nonces };
    }

    it('in the consent phase', async () => {
      const { scope } = page();
      const { fetch, nonces } = ingest(['env.navigator']);
      const { base } = options();
      expect((await collect({ ...base, scope, fetch })).status).toBe('sent');
      // The visitor takes the consent back while the prompt is open.
      const read = vi.fn((): Promise<unknown> => new Promise(() => {}));
      const prompt: Collector = { ...collector(() => read()), id: 'hw.geolocation', tier: 'T3' };
      const controller = new AbortController();
      const consent = { ...base, scope, fetch, collectors: [prompt], consentTier: 'T3' as const };
      const stopped = collectAfterConsent({ ...consent, signal: controller.signal });
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      controller.abort();
      expect(await stopped).toMatchObject({ status: 'stopped', mode: 'delta', error: null });
      // And gives it again.
      read.mockImplementation(async () => ({}));
      const again = await collectAfterConsent({ ...consent, signal: new AbortController().signal });
      expect(again.status).toBe('sent');
      expect(nonces).toEqual([base.nonce, `n_after_${base.nonce}`]);
    });

    it('in the interaction phase', async () => {
      const { scope } = page();
      const { fetch, nonces } = ingest(['behavior.keystroke-timing']);
      const { controller, base } = options();
      const at = {
        ...base,
        scope,
        fetch,
        collectors: behaviorCollectors.filter(({ id }) => id === 'behavior.keystroke-timing'),
        consentTier: 'T2' as const,
        interaction: { windowMs: 5000 },
      };
      expect((await collect(at)).status).toBe('sent');
      scope.dispatch('pointerdown', { type: 'pointerdown', isTrusted: true });
      // A snapshot of the phase is kept and armed as the beacon by now.
      await new Promise((resolve) => setTimeout(resolve, 200));
      controller.abort();
      scope.localStorage.map.clear(); // another tab could have collected meanwhile
      const again = await collect({ ...at, signal: new AbortController().signal });
      expect(again).toMatchObject({ status: 'sent', error: null });
      expect(nonces).toEqual([base.nonce, `n_after_${base.nonce}`]);
    });

    it('in the main run, as late as its payload is made ready', async () => {
      const { scope } = page();
      const { fetch, nonces } = ingest(['env.navigator']);
      const { controller, base } = options();
      class CompressionStream {
        constructor() {
          controller.abort();
          throw new Error('stopped');
        }
      }
      const native = scope.CompressionStream;
      scope.CompressionStream = CompressionStream as unknown as typeof native;
      expect((await collect({ ...base, scope, fetch })).status).toBe('stopped');
      scope.CompressionStream = native;
      const again = await collect({ ...base, scope, fetch, signal: new AbortController().signal });
      expect(again).toMatchObject({ status: 'sent', error: null });
      expect(nonces).toEqual([base.nonce]);
    });

    it('but not one that a beacon went out with', async () => {
      const { scope, beacons } = page();
      const { fetch, nonces } = ingest(['behavior.keystroke-timing']);
      const { controller, base } = options();
      const at = {
        ...base,
        scope,
        fetch,
        collectors: behaviorCollectors.filter(({ id }) => id === 'behavior.keystroke-timing'),
        consentTier: 'T2' as const,
        interaction: { windowMs: 5000 },
      };
      await collect(at);
      scope.dispatch('pointerdown', { type: 'pointerdown', isTrusted: true });
      await new Promise((resolve) => setTimeout(resolve, 200));
      scope.dispatch('pagehide');
      expect(beacons).toHaveLength(1);
      controller.abort();
      scope.localStorage.map.clear();
      const again = await collect({ ...at, signal: new AbortController().signal });
      expect(again).toMatchObject({ status: 'skipped', error: { name: 'NonceUnavailable' } });
      expect(again.error?.message).toContain('or may have');
      expect(nonces).toEqual([base.nonce]);
    });
  });

  it('sends as well in an engine that knows no throwIfAborted', async () => {
    const proto = AbortSignal.prototype as { throwIfAborted?: unknown };
    const native = proto.throwIfAborted;
    delete proto.throwIfAborted;
    try {
      const { scope } = page();
      const { fetch, sent } = api(STORED);
      const { base } = options();
      const { signal: _signal, ...plain } = base;
      expect((await collect({ ...plain, scope, fetch })).status).toBe('sent');
      expect(sent).toEqual(['/api/plan', '/api/collect']);
      const stopped = options();
      stopped.controller.abort();
      const send = fetchUntil(fetch, stopped.controller.signal);
      await expect(send?.('https://lab.example/api/plan', {})).rejects.toMatchObject({
        name: 'AbortError',
      });
    } finally {
      Object.defineProperty(proto, 'throwIfAborted', { value: native, configurable: true });
    }
  });

  it('is no different from a run without a signal while nothing stops it', async () => {
    const { scope } = page();
    const { fetch, sent } = api(STORED);
    const { base } = options();
    expect((await collect({ ...base, scope, fetch })).status).toBe('sent');
    expect(sent).toEqual(['/api/plan', '/api/collect']);
  });
});
