import { gzipSync } from 'node:zlib';
import { type CollectOutcome, collect, type NunchiOptions } from '@nunchi/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cssProbeMarkup, forgetVisit, sdkCollect } from '../src/collect/sdk.js';
import type { Collection, PageSession } from '../src/data/collection.js';
import { stubLocks } from './locks.js';

// How the page runs the SDK: what it lets the SDK do, and what it shows of what was sent. The SDK
// itself is replaced by a function that sends as it does; test/browser runs the real one.

const SESSION: PageSession = {
  sid: 's_8f2c41d0a7e94b1c',
  nonce: 'n_3b7e19c25d4f8a60',
  replaced: ['s_replaced'],
};
const PLAN = {
  planVersion: 1,
  planId: 'p_0123456789abcdef',
  mode: 'full',
  reason: 'new-browser',
  collect: ['env.navigator'],
  issuedAt: '2026-12-02T00:00:00Z',
  expiresAt: '2026-12-02T00:05:00Z',
};
const PAYLOAD = {
  payloadId: '0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b',
  sid: SESSION.sid,
  signals: [{ id: 'env.navigator' }, { id: 'env.intl' }],
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const outcome = (partial: Partial<CollectOutcome>): CollectOutcome => ({
  status: 'sent',
  mode: 'full',
  payloadId: null,
  sid: null,
  planId: null,
  envDigest: null,
  report: null,
  ack: null,
  error: null,
  ...partial,
});

const plan = (options: NunchiOptions) =>
  options.fetch?.('https://api.example/base/plan', { method: 'POST', body: '{"env":{}}' });
const payload = (options: NunchiOptions, attempt = 1) =>
  options.fetch?.('https://api.example/base/collect', {
    method: 'POST',
    headers: { 'Content-Encoding': 'gzip' },
    body: new Uint8Array(gzipSync(JSON.stringify({ ...PAYLOAD, attempt }))),
  });

/** Runs the page's collector with `sdk` in place of the SDK's `collect`. */
function start(
  sdk: (options: NunchiOptions) => Promise<CollectOutcome>,
  fetch: (url: string) => Promise<Response> = async (url) =>
    url.endsWith('/plan') ? json(PLAN) : json({ status: 'stored' }),
) {
  const states: Collection[] = [];
  const stop = new AbortController();
  const run = vi.fn(sdk);
  const done = sdkCollect({ apiBase: '/base', run, fetch: vi.fn(fetch) })(SESSION, {
    signal: stop.signal,
    onChange: (state) => states.push(state),
  });
  return { states, stop, run, done, last: () => states.at(-1) as Collection };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('what the page lets the SDK do', () => {
  it('reads for its own session, at consent tier T1, without the interaction phase', async () => {
    const { run, stop, done } = start(async () => outcome({}));
    await done;
    const options = run.mock.calls[0]?.[0] as NunchiOptions;
    expect(options).toMatchObject({
      endpoint: '/base',
      sid: SESSION.sid,
      nonce: SESSION.nonce,
      consentTier: 'T1',
      interaction: false,
    });
    // No permission was asked for, so none is claimed.
    expect(options.grantedPermissions).toBeUndefined();
    expect(options.signal).toBe(stop.signal);
  });

  it('passes every collector, media.ice included, for the SDK to choose from', async () => {
    const { run, done } = start(async () => outcome({}));
    await done;
    const ids = run.mock.calls[0]?.[0].collectors?.map(({ id }) => id) ?? [];
    expect(ids).toContain('env.navigator');
    expect(ids.filter((id) => id === 'media.ice')).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps everything above T1 from running, also without a plan', async () => {
    // The real SDK: no plan, so every collector that the tier allows would run.
    const { run, done } = start(async () => outcome({}));
    await done;
    const options = run.mock.calls[0]?.[0] as NunchiOptions;
    const ran: string[] = [];
    const watchedCollectors = options.collectors?.map((collector) => ({
      ...collector,
      supports: () => true,
      collect: async () => {
        ran.push(`${collector.tier} ${collector.id}`);
        return null;
      },
    }));
    const result = await collect({
      ...options,
      sid: 's_tiers',
      endpoint: 'https://api.example/base',
      contexts: false,
      scope: {},
      ...(watchedCollectors ? { collectors: watchedCollectors } : {}),
      fetch: async (url) => (url.endsWith('/plan') ? json({}, 500) : json({ status: 'stored' })),
    });
    expect(result.status).toBe('sent');
    expect(ran.length).toBeGreaterThan(20);
    expect(ran.filter((entry) => !/^T[01] /.test(entry))).toEqual([]);
  });

  it('gives the markup of the CSS probes only for a stylesheet of a version it has', async () => {
    const url = 'https://api.example/base/cp/n_3b7e19c25d4f8a60-hw5tdx2kcm4pr7nb/1/s.css';
    const markup = await cssProbeMarkup(url);
    expect(markup).toContain(url);
    expect(markup).not.toContain('{{stylesheet}}');
    // Version 2 adds the layout unit: 192 boxes before its container.
    const v2 = await cssProbeMarkup(url.replace('/1/', '/2/'));
    expect(v2).toContain(url.replace('/1/', '/2/'));
    expect(v2?.length).toBeGreaterThan((markup?.length ?? 0) + 192 * '<i></i>'.length);
    expect(await cssProbeMarkup(url.replace('/1/', '/3/'))).toBeNull();
  });
});

describe('the new session that the SDK asks for when its own is full', () => {
  it('is asked for while no other tab opens or deletes one', async () => {
    stubLocks();
    let release: () => void = () => {};
    const other = navigator.locks.request(
      'nunchi-demo:session',
      { signal: new AbortController().signal },
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const asked: string[] = [];
    const { done } = start(
      async (options) => {
        await options.fetch?.('https://api.example/base/session', { method: 'POST' });
        return outcome({});
      },
      async (url) => {
        asked.push(url);
        return json({});
      },
    );
    await settle();
    expect(asked).toEqual([]);
    release();
    await other;
    await done;
    expect(asked).toEqual(['https://api.example/base/session']);
  });

  it('is not asked for any more once the SDK has given up', async () => {
    stubLocks();
    void navigator.locks.request(
      'nunchi-demo:session',
      { signal: new AbortController().signal },
      () => new Promise<void>(() => {}),
    );
    const asked: string[] = [];
    const gaveUp = new AbortController();
    const { done } = start(
      async (options) => {
        const answer = options.fetch?.('https://api.example/base/session', {
          method: 'POST',
          signal: gaveUp.signal,
        });
        gaveUp.abort();
        await expect(answer).rejects.toMatchObject({ name: 'AbortError' });
        return outcome({});
      },
      async (url) => {
        asked.push(url);
        return json({});
      },
    );
    await done;
    expect(asked).toEqual([]);
  });
});

describe('what the page shows of it', () => {
  it('keeps the text of every request, as sent before compression, with its answer', async () => {
    const { done, last } = start(async (options) => {
      await plan(options);
      await payload(options);
      return outcome({});
    });
    await done;
    await settle();
    expect(last().phase).toBe('sent');
    expect(last().sent).toEqual([
      {
        id: `${SESSION.sid}/request-1`,
        kind: 'plan',
        json: '{"env":{}}',
        bytes: 10,
        count: null,
        answer: 'accepted',
      },
      {
        id: PAYLOAD.payloadId,
        kind: 'payload',
        json: JSON.stringify({ ...PAYLOAD, attempt: 1 }),
        bytes: JSON.stringify({ ...PAYLOAD, attempt: 1 }).length,
        count: 2,
        answer: 'accepted',
      },
    ]);
  });

  it('shows a retry in place of the try before, and what became of it', async () => {
    let tries = 0;
    const { done, last } = start(
      async (options) => {
        await payload(options, 1);
        await payload(options, 2)?.catch(() => undefined);
        return outcome({ status: 'unacknowledged' });
      },
      async () => {
        tries += 1;
        if (tries === 2) throw new TypeError('Failed to fetch');
        return json({}, 500);
      },
    );
    await done;
    await settle();
    expect(last().sent).toHaveLength(1);
    expect(last().sent[0]).toMatchObject({ answer: 'none' });
    expect(last().sent[0]?.json).toContain('"attempt":2');
  });

  it('lists the probes that ran, and how many', async () => {
    const probes = {
      iceServers: ['stun:a.example:3478'],
      resolverProbeUrl: 'https://n-1-abc.r.probe.example/r.gif?t=abc',
      cssProbeUrls: ['/s.css', '/h/0', '/h/7'].map(
        (path) => `https://api.example/base/cp/n_1-abc/1${path}`,
      ),
    };
    const { done, last } = start(async (options) => {
      await plan(options);
      options.onProbes?.(probes);
      return outcome({});
    });
    await done;
    await settle();
    const shown = last().sent.find(({ kind }) => kind === 'probes');
    expect(JSON.parse(shown?.json ?? '')).toEqual(probes);
    expect(shown).toMatchObject({ count: 5, answer: null });
  });

  it('leaves out what did not run, also when the plan asked for it', async () => {
    const asked = {
      iceServers: [{ urls: ['stun:a.example:3478'] }],
      resolverProbeUrl: 'https://n-1-abc.r.elsewhere.example/r.gif?t=abc',
      cssProbeStylesheetUrl: 'cp/n_1-abc/1/s.css',
    };
    const ran = (cssProbeUrls: string[]) => async (options: NunchiOptions) => {
      await plan(options);
      // No WebRTC here, and the page's policy blocks the resolver's host.
      options.onProbes?.({ iceServers: [], resolverProbeUrl: null, cssProbeUrls });
      return outcome({});
    };
    const fetch = async () => json({ ...PLAN, probes: asked });
    const some = start(ran(['https://api.example/base/cp/n_1-abc/1/s.css']), fetch);
    await some.done;
    await settle();
    const shown = some.last().sent.find(({ kind }) => kind === 'probes');
    expect(JSON.parse(shown?.json ?? '')).toEqual({
      cssProbeUrls: ['https://api.example/base/cp/n_1-abc/1/s.css'],
    });
    const none = start(ran([]), fetch);
    await none.done;
    await settle();
    expect(none.last().sent.map(({ kind }) => kind)).toEqual(['plan']);
  });

  it.each([429, 503])('says until when the server makes it wait after a %i', async (status) => {
    let release: () => void = () => undefined;
    const waits = new Promise<void>((resolve) => {
      release = resolve;
    });
    let tries = 0;
    const { done, states, last } = start(
      async (options) => {
        await payload(options);
        await waits;
        await payload(options, 2);
        return outcome({});
      },
      async () => {
        tries += 1;
        return tries === 1 ? json({}, status, { 'Retry-After': '30' }) : json({});
      },
    );
    await vi.waitFor(() => expect(last().phase).toBe('waiting'));
    const wait = Date.parse(last().retryAt ?? '') - Date.now();
    expect(wait).toBeGreaterThan(25_000);
    expect(wait).toBeLessThanOrEqual(30_000);
    const before = states.length;
    release();
    await done;
    // Sending again ends the wait.
    expect(states.slice(before).map(({ phase }) => phase)).toContain('collecting');
    expect(last()).toMatchObject({ phase: 'sent', retryAt: null });
  });

  it.each([{}, { 'Retry-After': '3600' }, { 'Retry-After': 'soon' }])(
    'promises no second try that this page will not make (%o)',
    async (headers) => {
      const { done, states } = start(
        async (options) => {
          await payload(options);
          return outcome({ status: 'unacknowledged' });
        },
        async () => json({}, 429, headers),
      );
      await done;
      expect(states.map(({ phase }) => phase)).not.toContain('waiting');
    },
  );

  it.each([
    [{ status: 'sent', mode: 'full' }, 'sent'],
    [{ status: 'sent', mode: 'delta' }, 'sent'],
    [{ status: 'sent', mode: 'heartbeat' }, 'known'],
    [{ status: 'skipped', mode: 'none' }, 'declined'],
    [{ status: 'skipped', error: { name: 'NonceUnavailable', message: '' } }, 'failed'],
    [{ status: 'follower', mode: 'full' }, 'other-tab'],
    [{ status: 'follower', mode: 'delta' }, 'other-tab'],
    // The other tab's run sent no values, or none but a record: nor does this page say so.
    [{ status: 'follower', mode: 'none' }, 'declined'],
    [{ status: 'follower', mode: 'heartbeat' }, 'known'],
    [{ status: 'unacknowledged' }, 'unconfirmed'],
    [{ status: 'lost' }, 'refused'],
    [{ status: 'stopped' }, 'stopped'],
    [{ status: 'failed' }, 'failed'],
  ] as [Partial<CollectOutcome>, string][])('tells the outcome %j as %s', async (end, phase) => {
    const { done, last, states } = start(async () => outcome(end));
    await done;
    expect(states[0]?.phase).toBe('collecting');
    expect(last().phase).toBe(phase);
  });
});

class MemoryStorage {
  constructor(readonly map: Map<string, string>) {}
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

describe('what an earlier page of the tab left behind', () => {
  const left = (sid: string) =>
    [
      `nunchi:pending:${sid}:main:id-${sid}`,
      JSON.stringify({
        payloadId: `id-${sid}`,
        attempt: 1,
        createdAt: Date.now(),
        payload: { ...PAYLOAD, sid },
      }),
    ] as const;

  it("is kept for this visit only: another visit's is never sent", async () => {
    const storage = new MemoryStorage(
      new Map([left(SESSION.sid), left('s_replaced'), left('s_deleted')]),
    );
    vi.stubGlobal('sessionStorage', storage);
    let atStart: string[] = [];
    const { done } = start(async () => {
      atStart = [...storage.map.keys()];
      return outcome({});
    });
    await done;
    expect(atStart).toEqual([left(SESSION.sid)[0], left('s_replaced')[0]]);
  });

  it('is forgotten with the visit, and nothing else is', () => {
    const own: [string, string][] = [
      ['nunchi:plan:s_1', 'p'],
      ['nunchi:done:s_1', 'x'],
      ['other', 'y'],
    ];
    const session = new MemoryStorage(new Map(own));
    const local = new MemoryStorage(new Map(own));
    vi.stubGlobal('sessionStorage', session);
    vi.stubGlobal('localStorage', local);
    forgetVisit();
    expect([...session.map.keys(), ...local.map.keys()]).toEqual(['other', 'other']);
  });

  it('blocked storage is no error', () => {
    vi.stubGlobal('sessionStorage', undefined);
    vi.stubGlobal('localStorage', undefined);
    expect(() => forgetVisit()).not.toThrow();
  });
});
