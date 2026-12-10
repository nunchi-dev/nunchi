import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { CollectOutcome } from '../../src/core/client.js';
import type { CollectPayload } from '../../src/core/payload.js';
import type { Collector } from '../../src/core/types.js';
import { movedPayloadId } from '../../src/core/uuid.js';

// Review findings sdk-core-1 (follow-up payloads reused the consumed page nonce) and sdk-core-4
// (an unacknowledged payload id was reused for a different payload), against a model of the
// capture server's rules (server/internal/store ClaimPayload, ingest/collect.go): a payload
// consumes its nonce, a nonce reused by another payload is answered 409, a known payload id is a
// duplicate, and a stored answer hands out the nonce for the page's next payload. A duplicate
// answer hands it out again only to the holder of the session cookie (`cookie`).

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

function page(sessionStorage = new MemoryStorage()) {
  return {
    location: { href: 'https://lab.example/', origin: 'https://lab.example', pathname: '/' },
    navigator: { userAgent: 'UA', platform: 'Linux', languages: ['en'], hardwareConcurrency: 4 },
    screen: { width: 1280, height: 800, colorDepth: 24 },
    devicePixelRatio: 1,
    Intl,
    sessionStorage,
    localStorage: new MemoryStorage(),
    CompressionStream: globalThis.CompressionStream,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function ingest(
  settings: { readonly collect?: readonly string[]; readonly cookie?: boolean } = {},
) {
  const used = new Map<string, string>();
  const followUp = new Map<string, string>();
  const log: Array<{
    sid: string;
    mode: string;
    nonce: string;
    payloadId: string;
    status: number;
    transport: 'fetch' | 'beacon';
  }> = [];
  /** Every payload body the server received, in order. */
  const payloads: CollectPayload[] = [];
  /** Beacons on their way: the server reads each before any later fetch. */
  const deliveries: Promise<void>[] = [];
  /** Sessions that hold their maximum of payloads, and whether POST /session starts a new one. */
  const full = new Set<string>();
  let sessions: 'start' | 'refuse' = 'start';
  /** Whether a new session reports the full ones it replaced, or none (the visit was deleted). */
  let replaces: 'full' | 'none' = 'full';
  /** Whether POST /session resumes the session it started last, as for its cookie holder. */
  let resume = false;
  let current: string | null = null;
  let resumed = 0;
  let sessionRequests = 0;
  let started = 0;
  let issued = 0;
  let failures = 0;
  let plans = 0;
  const planNonces: string[] = [];
  const decode = (bytes: Uint8Array, gzip: boolean) =>
    JSON.parse(
      gzip ? gunzipSync(bytes).toString('utf8') : new TextDecoder().decode(bytes),
    ) as CollectPayload;
  const receive = (payload: CollectPayload, transport: 'fetch' | 'beacon'): Response => {
    payloads.push(payload);
    const entry = {
      sid: payload.sid,
      mode: payload.mode,
      nonce: payload.nonce,
      payloadId: payload.payloadId,
      transport,
    };
    if (full.has(payload.sid)) {
      log.push({ ...entry, status: 413 });
      return json(413, {
        type: 'about:blank',
        title: 'Session full',
        status: 413,
        code: 'session-full',
      });
    }
    if (failures > 0) {
      failures -= 1;
      log.push({ ...entry, status: 503 });
      return json(503, {});
    }
    const next = followUp.get(payload.payloadId);
    if (next !== undefined) {
      log.push({ ...entry, status: 200 });
      return json(200, {
        status: 'duplicate',
        payloadId: payload.payloadId,
        ...(settings.cookie ? { nonce: next } : {}),
      });
    }
    const owner = used.get(payload.nonce);
    if (owner !== undefined && owner !== payload.payloadId) {
      log.push({ ...entry, status: 409 });
      return json(409, { code: 'nonce-reused' });
    }
    used.set(payload.nonce, payload.payloadId);
    issued += 1;
    const nonce = `n_followup_${issued}`;
    followUp.set(payload.payloadId, nonce);
    log.push({ ...entry, status: 200 });
    return json(200, { status: 'stored', payloadId: payload.payloadId, nonce });
  };
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith('/session')) {
      sessionRequests += 1;
      if (sessions === 'refuse') return json(429, { code: 'rate-limited' });
      const replaced = replaces === 'full' ? [...full] : [];
      if (resume && current !== null && !full.has(current)) {
        resumed += 1;
        return json(200, { sid: current, nonce: `n_resumed_000${resumed}`, replaced });
      }
      started += 1;
      current = `s_started_000${started}`;
      return json(200, { sid: current, nonce: `n_started_000${started}`, replaced });
    }
    if (url.endsWith('/plan')) {
      plans += 1;
      planNonces.push((JSON.parse(String(init?.body)) as { nonce: string }).nonce);
      // As ingest does: a consumed nonce gets no plan.
      if (used.has(planNonces[planNonces.length - 1] as string)) {
        return json(409, { code: 'nonce-used' });
      }
      return json(200, {
        planVersion: 1,
        planId: 'p_0123456789abcdef',
        mode: 'full',
        reason: 'new-browser',
        collect: settings.collect ?? ['env.navigator'],
        issuedAt: '2026-12-02T00:00:00Z',
        expiresAt: '2026-12-02T00:05:00Z',
      });
    }
    await Promise.all(deliveries);
    const headers = init?.headers as Record<string, string>;
    return receive(
      decode(init?.body as Uint8Array, headers['Content-Encoding'] === 'gzip'),
      'fetch',
    );
  };
  /** navigator.sendBeacon: the body goes out, and nobody reads the answer. */
  const beacon = (url: string, data: Blob): boolean => {
    const gzip = new URL(url).searchParams.get('encoding') === 'gzip';
    deliveries.push(
      data.arrayBuffer().then((buffer) => {
        receive(decode(new Uint8Array(buffer), gzip), 'beacon');
      }),
    );
    return true;
  };
  return {
    fetch,
    beacon,
    log,
    payloads,
    /** How many beacons went out. */
    get beacons() {
      return deliveries.length;
    },
    get plans() {
      return plans;
    },
    planNonces,
    failNext(count: number) {
      failures = count;
    },
    fill(sid: string) {
      full.add(sid);
    },
    refuseSessions() {
      sessions = 'refuse';
    },
    startSessions() {
      sessions = 'start';
    },
    /** The visitor deleted the visit: cookies are gone, so a new session replaced nothing. */
    deleteVisit() {
      replaces = 'none';
    },
    resumeSessions() {
      resume = true;
    },
    /** Payloads stored (not duplicates). */
    get stored() {
      return issued;
    },
    get sessionRequests() {
      return sessionRequests;
    },
  };
}

const navigator: Collector = {
  id: 'env.navigator',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 100,
  collect: async () => ({ userAgent: 'UA' }),
};

function consentCollector(): Collector & { runs: number } {
  const collector = {
    id: 'hw.geolocation' as const,
    version: 1,
    tier: 'T3' as const,
    stability: 'V' as const,
    cost: 'cheap' as const,
    contexts: ['window' as const],
    timeoutMs: 100,
    phase: 't5' as const,
    runs: 0,
    async collect() {
      collector.runs += 1;
      return { latitude: 0 };
    },
  };
  return collector;
}

/**
 * A page whose interactions, visibility and pagehide the test drives; its sendBeacon delivers
 * to `server`.
 */
function interactivePage(server: ReturnType<typeof ingest>, sessionStorage = new MemoryStorage()) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const onVisibility = new Set<() => void>();
  const userActivation = { hasBeenActive: false };
  const document = {
    visibilityState: 'visible',
    addEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') onVisibility.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'visibilitychange') onVisibility.delete(listener);
    },
  };
  const base = page(sessionStorage);
  const scope = {
    ...base,
    navigator: {
      ...base.navigator,
      userActivation,
      sendBeacon: (url: string, data: Blob) => server.beacon(url, data),
    },
    document,
    addEventListener(type: string, listener: (event: unknown) => void) {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  const dispatch = (type: string, event: object) => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener({ type, ...event });
  };
  return {
    scope,
    /** The visitor's first interaction; a touch's pointerdown gives no user activation. */
    interact(activates: boolean) {
      if (activates) userActivation.hasBeenActive = true;
      dispatch('pointerdown', { isTrusted: true });
    },
    /** The page goes into the back/forward cache: pagehide fires, and the page lives on. */
    pagehide() {
      dispatch('pagehide', { persisted: true });
    },
    /** The tab is hidden: the interaction window closes early. */
    hide() {
      document.visibilityState = 'hidden';
      for (const listener of [...onVisibility]) listener();
    },
  };
}

/** Collectors that need the user activation an interaction gives (T2, and T4 research). */
const liveProps: Collector = {
  id: 'audio.live.props',
  version: 1,
  tier: 'T2',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  requires: { userActivation: true },
  timeoutMs: 100,
  collect: async () => ({ sampleRate: 48000 }),
};
const liveFft: Collector = { ...liveProps, id: 'audio.live.fft', tier: 'T4' };

/** A T2 collector without requirements. */
const pointer: Collector = {
  id: 'hw.pointer',
  version: 1,
  tier: 'T2',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 100,
  collect: async () => ({ pointer: 'fine' }),
};

/** A passive T2 collector (it observes): each read returns the next count. */
function pageActivity(): Collector & { reads: number } {
  const collector = {
    id: 'behavior.page-activity' as const,
    version: 1,
    tier: 'T2' as const,
    stability: 'V' as const,
    cost: 'cheap' as const,
    contexts: ['window' as const],
    timeoutMs: 100,
    reads: 0,
    observe() {},
    async collect() {
      collector.reads += 1;
      return { read: collector.reads };
    },
  };
  return collector;
}

/** The outcome the interaction phase reports to onInteraction. */
function interactionOutcome() {
  let resolve: (outcome: CollectOutcome) => void = () => undefined;
  const promise = new Promise<CollectOutcome>((done) => {
    resolve = done;
  });
  return { promise, onInteraction: (outcome: CollectOutcome) => resolve(outcome) };
}

/** A fresh copy of the SDK client: the module state of a new page. */
async function newPage() {
  vi.resetModules();
  return import('../../src/core/client.js');
}

// The first import transforms the whole collector graph, which can take seconds on a loaded
// machine; later fresh copies only evaluate it again.
beforeAll(() => import('../../src/core/client.js'), 60_000);

const options = (sid: string, server: ReturnType<typeof ingest>, scope: object) => ({
  endpoint: '/nunchi',
  sid,
  nonce: 'n_page_nonce_0001',
  contexts: false as const,
  interaction: false as const,
  fetch: server.fetch,
  scope,
});

describe('follow-up payloads and the page nonce', () => {
  it('send a consent payload after collect() with the nonce of the main answer', async () => {
    const { collect, collectAfterConsent } = await newPage();
    const server = ingest();
    const consent = consentCollector();
    const base = options('s_followup_0001', server, page());
    expect((await collect({ ...base, collectors: [navigator] })).status).toBe('sent');
    const outcome = await collectAfterConsent({
      ...base,
      collectors: [consent],
      consentTier: 'T3',
      grantedPermissions: ['geolocation'],
    });
    expect(outcome.status).toBe('sent');
    expect(server.log.map((e) => [e.mode, e.nonce, e.status])).toEqual([
      ['full', 'n_page_nonce_0001', 200],
      ['delta', 'n_followup_1', 200],
    ]);
  });

  it('send concurrent follow-ups one after another, each with the previous answer nonce', async () => {
    const { collect, collectAfterConsent } = await newPage();
    const server = ingest();
    const base = options('s_followup_0002', server, page());
    await collect({ ...base, collectors: [navigator] });
    const consent = { ...base, collectors: [consentCollector()], consentTier: 'T3' as const };
    const outcomes = await Promise.all([
      collectAfterConsent(consent),
      collectAfterConsent(consent),
    ]);
    expect(outcomes.map((o) => o.status)).toEqual(['sent', 'sent']);
    expect(server.log.map((e) => [e.nonce, e.status])).toEqual([
      ['n_page_nonce_0001', 200],
      ['n_followup_1', 200],
      ['n_followup_2', 200],
    ]);
  });

  // Review finding contracts-sdk-r4-3: the consent payload read the environment again and named no
  // plan, so a small delta marked the browser as collected in an environment it was not.
  it('name the plan and environment of the main run in the consent payload', async () => {
    const { collect, collectAfterConsent } = await newPage();
    const server = ingest();
    const scope = page();
    const base = options('s_followup_0010', server, scope);
    const consent = { ...base, collectors: [consentCollector()], consentTier: 'T3' as const };
    await collect({ ...base, collectors: [navigator] });
    scope.devicePixelRatio = 1.5;
    const outcome = await collectAfterConsent(consent);
    const [main, delta] = server.payloads;
    expect(main?.planId).toBe('p_0123456789abcdef');
    expect(delta).toMatchObject({ mode: 'delta', planId: main?.planId });
    expect(delta?.envDigest).toBe(main?.envDigest);
    expect(outcome).toMatchObject({ planId: main?.planId, envDigest: main?.envDigest });

    // A later run of the page is the main run from then on (a new scope stands for the expired
    // cross-tab completion marker).
    const later = { ...page(), devicePixelRatio: 2 };
    await collect({ ...base, scope: later, collectors: [navigator] });
    await collectAfterConsent({ ...consent, scope: page() });
    const [, , again, after] = server.payloads;
    expect(again?.mode).toBe('full');
    expect(again?.envDigest).not.toBe(main?.envDigest);
    expect(after?.envDigest).toBe(again?.envDigest);
  });

  /** The server plans nothing: the page asked too often. */
  const rateLimited =
    (server: ReturnType<typeof ingest>) => async (url: string, init?: RequestInit) =>
      url.endsWith('/plan')
        ? json(200, {
            planVersion: 1,
            planId: 'p_00000000000000ff',
            mode: 'none',
            reason: 'rate-limited',
            collect: [],
            issuedAt: '2026-12-02T00:00:00Z',
            expiresAt: '2026-12-02T00:05:00Z',
          })
        : server.fetch(url, init);

  // Review finding sdk-core-r7-1: such a page named the environment of the click.
  it('name the environment of a run that had nothing to send, when no other did', async () => {
    const { collect, collectAfterConsent } = await newPage();
    const server = ingest();
    const scope = page();
    const base = options('s_followup_0014', server, scope);
    const none = await collect({ ...base, fetch: rateLimited(server), collectors: [navigator] });
    expect(none).toMatchObject({ status: 'skipped', mode: 'none' });
    scope.devicePixelRatio = 2;
    await collectAfterConsent({ ...base, collectors: [consentCollector()], consentTier: 'T3' });
    expect(server.payloads[0]).toMatchObject({
      mode: 'delta',
      planId: 'p_00000000000000ff',
      envDigest: none.envDigest,
    });
  });

  // Review finding sdk-core-r6-2: a run that sent nothing replaced the run that did, and a page
  // that waited for another tab named the environment of the click.
  it('name the main run that sent a payload, also after a plan of none', async () => {
    const { collect, collectAfterConsent } = await newPage();
    const server = ingest();
    const base = options('s_followup_0012', server, page());
    await collect({ ...base, collectors: [navigator] });
    const none = await collect({
      ...base,
      scope: { ...page(), devicePixelRatio: 2 },
      fetch: rateLimited(server),
      collectors: [navigator],
    });
    expect(none).toMatchObject({ status: 'skipped', planId: 'p_00000000000000ff' });
    await collectAfterConsent({ ...base, collectors: [consentCollector()], consentTier: 'T3' });
    const [main, delta] = server.payloads;
    expect(delta).toMatchObject({
      mode: 'delta',
      planId: 'p_0123456789abcdef',
      envDigest: main?.envDigest,
    });
  });

  it('name the environment a page had when it found that another tab collected', async () => {
    const server = ingest();
    const localStorage = new MemoryStorage();
    const first = await newPage();
    const base = options('s_followup_0013', server, { ...page(), localStorage });
    await first.collect({ ...base, collectors: [navigator] });

    const second = await newPage();
    const scope = { ...page(), localStorage };
    const other = { ...base, scope, nonce: 'n_page_nonce_0002' };
    const follower = await second.collect({ ...other, collectors: [navigator] });
    expect(follower.status).toBe('follower');
    scope.devicePixelRatio = 1.5;
    const consent = await second.collectAfterConsent({
      ...other,
      collectors: [consentCollector()],
      consentTier: 'T3',
    });
    expect(consent.status).toBe('sent');
    const [main, delta] = server.payloads;
    expect(delta?.envDigest).toBe(main?.envDigest);
    expect(consent.envDigest).toBe(follower.envDigest);
  });

  it('read the environment for a consent payload on a page without a main run', async () => {
    const { collectAfterConsent } = await newPage();
    const server = ingest();
    const base = options('s_followup_0011', server, page());
    const consent = { ...base, collectors: [consentCollector()], consentTier: 'T3' as const };
    expect((await collectAfterConsent(consent)).status).toBe('sent');
    expect(server.payloads[0]?.envDigest).toHaveLength(64);
    expect(server.payloads[0]).not.toHaveProperty('planId');
  });

  it('run the collectors named in ids after consent, whatever their phase', async () => {
    // W7's demo: the visitor opts in to the research dataset after seeing the results, so the
    // persistence audit (T1) has to run then, with the grant.
    const { collect, collectAfterConsent } = await newPage();
    const server = ingest();
    const base = options('s_followup_0004', server, page());
    await collect({ ...base, collectors: [navigator] });
    let granted: readonly string[] = [];
    const audit: Collector = {
      id: 'storage.persistence-audit',
      version: 1,
      tier: 'T1',
      stability: 'S',
      cost: 'cheap',
      contexts: ['window'],
      timeoutMs: 100,
      async collect({ grantedPermissions }) {
        granted = grantedPermissions;
        return { mode: 'audit' };
      },
    };
    const consent = consentCollector();
    const outcome = await collectAfterConsent({
      ...base,
      collectors: [audit, consent],
      ids: ['storage.persistence-audit'],
      grantedPermissions: ['research-contribution'],
    });
    expect(outcome.status).toBe('sent');
    expect(outcome.report?.results.map((r) => r.id)).toEqual(['storage.persistence-audit']);
    expect(granted).toEqual(['research-contribution']);
    expect(consent.runs).toBe(0);
    expect(server.log.map((e) => [e.mode, e.nonce])).toEqual([
      ['full', 'n_page_nonce_0001'],
      ['delta', 'n_followup_1'],
    ]);
  });

  it('send no follow-up, and run no consent collector, without an unused nonce', async () => {
    const { collect, collectAfterConsent } = await newPage();
    const server = ingest();
    const base = options('s_followup_0003', server, page());
    server.failNext(3); // the main payload stays unacknowledged
    expect((await collect({ ...base, collectors: [navigator] })).status).toBe('unacknowledged');
    const consent = consentCollector();
    const outcome = await collectAfterConsent({
      ...base,
      collectors: [consent],
      consentTier: 'T3',
    });
    expect(outcome.status).toBe('skipped');
    expect(outcome.error?.name).toBe('NonceUnavailable');
    expect(consent.runs).toBe(0);
    expect(server.log.every((e) => e.status !== 409)).toBe(true);
    expect(server.log.map((e) => e.mode)).toEqual(['full', 'full', 'full']);
  }, 10_000);
});

describe('a full session', () => {
  // Review finding contracts-api-r2-1: past its payload limit a session answers 413 session-full
  // for good; POST /session then starts a new session, and the payload goes there.
  it('sends the payload to the session the server starts, and the page follows it', async () => {
    const { collect, collectAfterConsent } = await newPage();
    const server = ingest();
    server.fill('s_full_00000001');
    const base = options('s_full_00000001', server, page());
    const main = await collect({ ...base, collectors: [navigator] });
    expect(main.status).toBe('sent');
    expect(main.sid).toBe('s_started_0001');
    expect(server.log.map((e) => [e.sid, e.nonce, e.status])).toEqual([
      ['s_full_00000001', 'n_page_nonce_0001', 413],
      ['s_started_0001', 'n_started_0001', 200],
    ]);
    // A different body (sid, nonce) is a different payload: it has its own id.
    expect(server.log[1]?.payloadId).not.toBe(server.log[0]?.payloadId);
    expect(main.payloadId).toBe(server.log[1]?.payloadId);
    // The page's later payloads go to the new session, with the nonce of its last answer.
    const consent = await collectAfterConsent({
      ...base,
      collectors: [consentCollector()],
      consentTier: 'T3',
    });
    expect(consent.status).toBe('sent');
    expect(consent.sid).toBe('s_started_0001');
    expect(server.log[2]).toMatchObject({ sid: 's_started_0001', nonce: 'n_followup_1' });
  });

  it('keeps the payload when no new session comes back, and the next page moves it', async () => {
    // Review finding sdk-core-r3-1: the payload was forgotten as soon as the session answered
    // 413, so one failed POST /session lost it.
    const storage = new MemoryStorage();
    const server = ingest();
    server.fill('s_full_00000002');
    server.refuseSessions();
    const first = await newPage();
    const main = await first.collect({
      ...options('s_full_00000002', server, page(storage)),
      collectors: [navigator],
    });
    expect(main.status).toBe('unacknowledged');
    expect(main.ack).toMatchObject({ status: 413, code: 'session-full' });
    expect(main.sid).toBe('s_full_00000002');
    expect(server.sessionRequests).toBe(3);
    expect(server.log).toHaveLength(1);
    const kept = [...storage.map.entries()].filter(([key]) => key.startsWith('nunchi:pending:'));
    expect(kept.map(([, value]) => JSON.parse(value))).toMatchObject([
      { payloadId: main.payloadId, sessionFull: true, moveTries: 1 },
    ]);

    // The next page of the tab: POST /session works again. The kept payload goes to the new
    // session, and is not sent to the full one again.
    server.startSessions();
    const second = await newPage();
    const next = await second.collect({
      ...options('s_full_00000002', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      collectors: [navigator],
    });
    expect(next.status).toBe('sent');
    // The mock starts a session for every POST /session: the kept payload asked first.
    await vi.waitFor(() =>
      expect(server.log.filter((e) => e.nonce.startsWith('n_started_'))).toMatchObject([
        { sid: 's_started_0001', nonce: 'n_started_0001', status: 200 },
        { sid: 's_started_0002', nonce: 'n_started_0002', status: 200 },
      ]),
    );
    const moved = server.log.find((e) => e.nonce === 'n_started_0001');
    expect(moved?.payloadId).not.toBe(main.payloadId);
    expect(next.sid).toBe('s_started_0002');
    // The kept payload went to the full session once only.
    expect(server.log.filter((e) => e.payloadId === main.payloadId)).toHaveLength(1);
    await vi.waitFor(() =>
      expect([...storage.map.keys()].filter((key) => key.startsWith('nunchi:pending:'))).toEqual(
        [],
      ),
    );
  }, 20_000);

  it('moves a payload an earlier page kept once its session answers session-full', async () => {
    // Review finding sdk-core-r3-1: the resend of a kept payload had no way out of a full session,
    // and the next page found no payload kept under a session it no longer runs in.
    const storage = new MemoryStorage();
    const server = ingest();
    const first = await newPage();
    const base = options('s_full_00000003', server, page(storage));
    expect((await first.collect({ ...base, collectors: [navigator] })).status).toBe('sent');
    server.failNext(3);
    const consent = await first.collectAfterConsent({
      ...base,
      collectors: [consentCollector()],
      consentTier: 'T3',
    });
    expect(consent.status).toBe('unacknowledged');

    // Meanwhile the session filled up; the next page already runs in the session that replaced it.
    server.fill('s_full_00000003');
    const second = await newPage();
    const next = await second.collect({
      ...options('s_next_00000003', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      consentTier: 'T3',
      collectors: [navigator],
    });
    expect(next.status).toBe('sent');
    await vi.waitFor(() =>
      expect(server.log.filter((e) => e.nonce === 'n_started_0001')).toMatchObject([
        { sid: 's_started_0001', mode: 'delta', status: 200 },
      ]),
    );
    expect(
      server.log.filter((e) => e.payloadId === consent.payloadId).map((e) => e.status),
    ).toEqual([503, 503, 503, 413]);
    await vi.waitFor(() =>
      expect([...storage.map.keys()].filter((key) => key.startsWith('nunchi:pending:'))).toEqual(
        [],
      ),
    );
  }, 20_000);
});

describe('a payload kept for a full session', () => {
  const kept = (storage: MemoryStorage) =>
    [...storage.map.keys()].filter((key) => key.startsWith('nunchi:pending:'));

  /** A first page whose payload its full session refused, with no new session to move it to. */
  async function keepRefused(
    sid: string,
    server: ReturnType<typeof ingest>,
    storage: MemoryStorage,
  ) {
    server.fill(sid);
    server.refuseSessions();
    const first = await newPage();
    const main = await first.collect({
      ...options(sid, server, page(storage)),
      collectors: [navigator],
    });
    expect(main.status).toBe('unacknowledged');
    expect(kept(storage)).toHaveLength(1);
    server.startSessions();
    return main;
  }

  // Review finding sdk-core-r4-1: after "Delete my data", which clears the cookies but not the
  // tab's sessionStorage, the next page moved the payload collected before the deletion into the
  // new session.
  it('is dropped when the new session replaced nothing (the visit was deleted)', async () => {
    const storage = new MemoryStorage();
    const server = ingest();
    await keepRefused('s_full_00000004', server, storage);
    server.deleteVisit();
    const second = await newPage();
    const next = await second.collect({
      ...options('s_after_delete_01', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      collectors: [navigator],
    });
    expect(next.status).toBe('sent');
    await vi.waitFor(() => expect(kept(storage)).toEqual([]));
    expect(server.sessionRequests).toBe(4);
    expect(server.log.filter((e) => e.status === 200).map((e) => e.sid)).toEqual([
      's_after_delete_01',
    ]);
  }, 20_000);

  // Review finding sdk-core-r4-1: a tab restored a day later stored the day-old payload in a new
  // session as fresh evidence.
  it('is dropped once it is older than an hour, without asking for a session', async () => {
    const storage = new MemoryStorage();
    const server = ingest();
    await keepRefused('s_full_00000005', server, storage);
    for (const [key, value] of storage.map) {
      if (!key.startsWith('nunchi:pending:')) continue;
      const entry = JSON.parse(value) as { createdAt: number };
      storage.map.set(key, JSON.stringify({ ...entry, createdAt: Date.now() - 3_600_001 }));
    }
    const second = await newPage();
    const next = await second.collect({
      ...options('s_next_00000005', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      collectors: [navigator],
    });
    expect(next.status).toBe('sent');
    await vi.waitFor(() => expect(kept(storage)).toEqual([]));
    expect(server.sessionRequests).toBe(3);
    expect(server.log.filter((e) => e.status === 200).map((e) => e.sid)).toEqual([
      's_next_00000005',
    ]);
  }, 20_000);

  // Review finding sdk-core-r4-3: a duplicated tab copies sessionStorage, and each copy moved the
  // kept payload under a new payload id, so ingest stored it twice.
  it('moves from two tabs under one payload id, so ingest stores it once', async () => {
    const storage = new MemoryStorage();
    const server = ingest();
    const main = await keepRefused('s_full_00000007', server, storage);
    const copy = new MemoryStorage();
    for (const [key, value] of storage.map) copy.map.set(key, value);
    server.resumeSessions();
    const tabA = await newPage();
    await tabA.collect({
      ...options('s_tab_a_0000007', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      collectors: [navigator],
    });
    await vi.waitFor(() => expect(kept(storage)).toEqual([]));
    const tabB = await newPage();
    await tabB.collect({
      ...options('s_tab_b_0000007', server, page(copy)),
      nonce: 'n_page_nonce_0003',
      collectors: [navigator],
    });
    await vi.waitFor(() => expect(kept(copy)).toEqual([]));
    const moved = server.log.filter((e) => e.sid === 's_started_0001');
    const id = movedPayloadId(main.payloadId as string);
    expect(moved.map((e) => [e.payloadId, e.status])).toEqual([
      [id, 200],
      [id, 200],
    ]);
    // Both pages' own payloads and the moved one: the second move is a duplicate.
    expect(server.stored).toBe(3);
  }, 20_000);

  // Review finding sdk-core-r3-1 (round 4): a payload the tab could not keep (over
  // MAX_KEPT_PAYLOAD_CHARS, or sessionStorage blocked) was reported as pending for a later page
  // that cannot see it.
  it('is reported lost when the tab could not keep it and no new session took it', async () => {
    const blocked = new MemoryStorage();
    blocked.setItem = () => {
      throw new DOMException('The storage is blocked.', 'SecurityError');
    };
    const server = ingest();
    server.fill('s_full_00000006');
    server.refuseSessions();
    const { collect } = await newPage();
    const main = await collect({
      ...options('s_full_00000006', server, page(blocked)),
      collectors: [navigator],
    });
    expect(main.status).toBe('lost');
    expect(main.ack).toMatchObject({ status: 413, code: 'session-full' });
  }, 20_000);

  // Review findings sdk-core-r5-2, sdk-engine-hw-storage-r5-1 and r5-2: the interaction payload,
  // and a copy the new session refused as well, were reported as pending for a later page.
  it('is reported lost when the new session is full as well', async () => {
    const storage = new MemoryStorage();
    const server = ingest();
    server.fill('s_full_00000008');
    server.fill('s_started_0001');
    const { collect } = await newPage();
    const main = await collect({
      ...options('s_full_00000008', server, page(storage)),
      collectors: [navigator],
    });
    expect(main.status).toBe('lost');
    expect(main.sid).toBe('s_started_0001');
    expect(main.ack).toMatchObject({ status: 413, code: 'session-full' });
    expect(kept(storage)).toEqual([]);
  }, 20_000);

  describe('of the interaction', () => {
    /** The interaction payload of a page whose session filled up after its main payload. */
    async function interactionPayload(
      sid: string,
      storage: MemoryStorage,
      fillUp: (server: ReturnType<typeof ingest>) => void,
    ) {
      const { collect } = await newPage();
      const server = ingest({ collect: ['env.navigator', 'hw.pointer'] });
      const tab = interactivePage(server, storage);
      const interaction = interactionOutcome();
      const main = await collect({
        ...options(sid, server, tab.scope),
        consentTier: 'T2',
        interaction: { windowMs: 50 },
        onInteraction: interaction.onInteraction,
        collectors: [navigator, pointer],
      });
      expect(main.status).toBe('sent');
      server.fill(sid);
      fillUp(server);
      tab.interact(false);
      return interaction.promise;
    }

    it('is reported lost when the tab could not keep it', async () => {
      const blocked = new MemoryStorage();
      blocked.setItem = () => {
        throw new DOMException('The storage is blocked.', 'SecurityError');
      };
      const outcome = await interactionPayload('s_full_00000009', blocked, (server) =>
        server.refuseSessions(),
      );
      expect(outcome.status).toBe('lost');
      expect(outcome.ack).toMatchObject({ status: 413, code: 'session-full' });
    }, 20_000);

    it('is reported lost when the new session replaced nothing', async () => {
      const storage = new MemoryStorage();
      const outcome = await interactionPayload('s_full_00000010', storage, (server) =>
        server.deleteVisit(),
      );
      expect(outcome.status).toBe('lost');
      expect(kept(storage)).toEqual([]);
    }, 20_000);

    it('is reported lost when the new session is full as well', async () => {
      const storage = new MemoryStorage();
      const outcome = await interactionPayload('s_full_00000011', storage, (server) =>
        server.fill('s_started_0001'),
      );
      expect(outcome.status).toBe('lost');
      expect(kept(storage)).toEqual([]);
    }, 20_000);

    it('stays unacknowledged while the tab keeps it for a later page', async () => {
      const storage = new MemoryStorage();
      const outcome = await interactionPayload('s_full_00000012', storage, (server) =>
        server.refuseSessions(),
      );
      expect(outcome.status).toBe('unacknowledged');
      expect(kept(storage)).toHaveLength(1);
    }, 20_000);
  });
});

// Review finding sdk-core-r6-3: such a payload is deleted, but was reported as pending.
describe('a payload that ingest refuses for good', () => {
  const refuse =
    (server: ReturnType<typeof ingest>, status: number, sid: string) =>
    async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/collect')) return server.fetch(url, init);
      const answer = await server.fetch(url, init);
      return server.payloads[server.payloads.length - 1]?.sid === sid
        ? json(status, { code: 'refused' })
        : answer;
    };

  it.each([400, 403, 409, 413])('is reported lost (%i)', async (status) => {
    const storage = new MemoryStorage();
    const server = ingest();
    const sid = `s_refused_00${status}`;
    const { collect } = await newPage();
    const main = await collect({
      ...options(sid, server, page(storage)),
      fetch: refuse(server, status, sid),
      collectors: [navigator],
    });
    expect(main).toMatchObject({ status: 'lost', ack: { status } });
    expect([...storage.map.keys()].filter((key) => key.startsWith('nunchi:pending:'))).toEqual([]);
  });

  it('is reported lost when the session it moved to refuses it', async () => {
    const server = ingest();
    server.fill('s_refused_00001');
    const { collect } = await newPage();
    const main = await collect({
      ...options('s_refused_00001', server, page()),
      fetch: refuse(server, 403, 's_started_0001'),
      collectors: [navigator],
    });
    expect(main).toMatchObject({ status: 'lost', sid: 's_started_0001', ack: { status: 403 } });
  });
});

describe('a payload the server asks to send later (Retry-After over a minute)', () => {
  it.each([
    ['unacknowledged', 'the tab keeps it', true],
    ['lost', 'the tab could not keep it', false],
  ])('is %s when %s', async (status, _when, keeps) => {
    const storage = new MemoryStorage();
    if (!keeps) {
      storage.setItem = () => {
        throw new DOMException('The storage is blocked.', 'SecurityError');
      };
    }
    const server = ingest();
    const { collect } = await newPage();
    const main = await collect({
      ...options(`s_later_0000000${keeps ? 1 : 2}`, server, page(storage)),
      fetch: async (url: string, init?: RequestInit) =>
        url.endsWith('/collect')
          ? new Response('{}', { status: 429, headers: { 'Retry-After': '120' } })
          : server.fetch(url, init),
      collectors: [navigator],
    });
    expect(main.status).toBe(status);
  });
});

describe('a repeated collect() on the same page', () => {
  // Review finding cross-payload-path-6 (case 2): a second run after the cross-tab completion
  // marker expired reused the consumed page nonce. A new scope stands for the expired marker; the
  // page (module state, sid and nonce) is the same.
  it('sends with the nonce of the previous answer', async () => {
    const { collect } = await newPage();
    const server = ingest();
    const base = options('s_repeat_00001', server, page());
    expect((await collect({ ...base, collectors: [navigator] })).status).toBe('sent');
    const again = await collect({ ...base, scope: page(), collectors: [navigator] });
    expect(again.status).toBe('sent');
    expect(server.log.map((e) => [e.nonce, e.status])).toEqual([
      ['n_page_nonce_0001', 200],
      ['n_followup_1', 200],
    ]);
    // Review finding sdk-core-r2-1: the repeated run asks for its plan with the open nonce too.
    expect(server.planNonces).toEqual(['n_page_nonce_0001', 'n_followup_1']);
  });

  it('asks for no plan and runs no collector once no unused nonce is left', async () => {
    const { collect } = await newPage();
    const server = ingest();
    const base = options('s_repeat_00002', server, page());
    server.failNext(3);
    expect((await collect({ ...base, collectors: [navigator] })).status).toBe('unacknowledged');
    let runs = 0;
    const counted: Collector = {
      ...navigator,
      collect: async () => {
        runs += 1;
        return { userAgent: 'UA' };
      },
    };
    const plans = server.plans;
    const secondScope = page();
    const again = await collect({ ...base, scope: secondScope, collectors: [counted] });
    expect(again.status).toBe('skipped');
    expect(again.error?.name).toBe('NonceUnavailable');
    expect(runs).toBe(0);
    // Review finding sdk-core-r2-4: the skipped run leaves no completion marker, so another tab
    // with a nonce of its own still collects.
    expect(
      [...secondScope.localStorage.map.keys()].some((key) => key.startsWith('nunchi:done:')),
    ).toBe(false);
    expect(server.plans).toBe(plans);
    expect(server.log).toHaveLength(3);
  }, 10_000);
});

describe('unacknowledged payloads of an earlier page', () => {
  it('are neither resent nor kept once the consent they need is withdrawn', async () => {
    // Review finding sdk-core-r2-3: a later page resent a kept T3 payload whatever the consent.
    const server = ingest();
    const storage = new MemoryStorage();
    const first = await newPage();
    const base = options('s_left_000002', server, page(storage));
    expect((await first.collect({ ...base, collectors: [navigator] })).status).toBe('sent');
    server.failNext(3);
    const consent = await first.collectAfterConsent({
      ...base,
      collectors: [consentCollector()],
      consentTier: 'T3',
      grantedPermissions: ['geolocation'],
    });
    expect(consent.status).toBe('unacknowledged');

    // The visitor withdrew the consent: the next page runs at T1 without grants.
    const second = await newPage();
    const next = await second.collect({
      ...options('s_left_000002', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      collectors: [navigator],
    });
    expect(next.status).toBe('sent');
    expect(server.log.filter((e) => e.payloadId === consent.payloadId)).toHaveLength(3);
    expect([...storage.map.keys()].filter((key) => key.startsWith('nunchi:pending:'))).toEqual([]);
  }, 15_000);

  // Review finding sdk-core-r6-1: a payload held back for its Retry-After skipped that check.
  it('are dropped without that consent, also while the server has asked to wait', async () => {
    const server = ingest();
    const storage = new MemoryStorage();
    const first = await newPage();
    const base = options('s_left_000003', server, page(storage));
    expect((await first.collect({ ...base, collectors: [navigator] })).status).toBe('sent');
    const later = (payloads: number) => async (url: string, init?: RequestInit) =>
      url.endsWith('/collect') && payloads-- > 0
        ? new Response('{}', { status: 429, headers: { 'Retry-After': '1800' } })
        : server.fetch(url, init);
    const consent = await first.collectAfterConsent({
      ...base,
      fetch: later(1),
      collectors: [consentCollector()],
      consentTier: 'T3',
      grantedPermissions: ['geolocation'],
    });
    expect(consent.status).toBe('unacknowledged');
    const kept = () => [...storage.map.keys()].filter((key) => key.startsWith('nunchi:pending:'));
    const entry = kept()[0] as string;

    // With the consent, the next page keeps it and does not send it yet.
    const second = await newPage();
    await second.collect({
      ...options('s_left_000003', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      consentTier: 'T3',
      grantedPermissions: ['geolocation'],
      collectors: [navigator],
    });
    expect(kept()).toEqual([entry]);
    expect(server.payloads.some((p) => p.payloadId === consent.payloadId)).toBe(false);

    // Without it, the next page drops it at once.
    const third = await newPage();
    await third.collect({
      ...options('s_left_000003', server, page(storage)),
      nonce: 'n_page_nonce_0003',
      collectors: [navigator],
    });
    expect(kept()).toEqual([]);
    expect(server.payloads.some((p) => p.payloadId === consent.payloadId)).toBe(false);
  });

  it('are resent once the time the server asked to wait is over', async () => {
    const server = ingest();
    const storage = new MemoryStorage();
    const first = await newPage();
    const held = await first.collect({
      ...options('s_left_000004', server, page(storage)),
      fetch: async (url: string, init?: RequestInit) =>
        url.endsWith('/collect')
          ? new Response('{}', { status: 429, headers: { 'Retry-After': '1800' } })
          : server.fetch(url, init),
      collectors: [navigator],
    });
    expect(held.status).toBe('unacknowledged');
    for (const [key, value] of storage.map) {
      if (!key.startsWith('nunchi:pending:')) continue;
      const entry = JSON.parse(value) as { notBefore: number };
      storage.map.set(key, JSON.stringify({ ...entry, notBefore: Date.now() - 1 }));
    }
    const second = await newPage();
    await second.collect({
      ...options('s_left_000004', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      collectors: [navigator],
    });
    await vi.waitFor(() =>
      expect(server.log.filter((e) => e.payloadId === held.payloadId)).toMatchObject([
        { status: 200 },
      ]),
    );
  });

  it('are resent unchanged by the next page, which collects under a new payload id', async () => {
    const server = ingest();
    const storage = new MemoryStorage();
    const first = await newPage();
    server.failNext(3);
    const page1 = await first.collect({
      ...options('s_left_000001', server, page(storage)),
      collectors: [navigator],
    });
    expect(page1.status).toBe('unacknowledged');

    const second = await newPage();
    const page2 = await second.collect({
      ...options('s_left_000001', server, page(storage)),
      nonce: 'n_page_nonce_0002',
      collectors: [navigator],
    });
    expect(page2.status).toBe('sent');
    expect(page2.payloadId).not.toBe(page1.payloadId);
    await vi.waitFor(() => expect(server.log).toHaveLength(5));
    const resent = server.log.filter((e) => e.payloadId === page1.payloadId);
    expect(resent.map((e) => [e.nonce, e.status])).toEqual([
      ['n_page_nonce_0001', 503],
      ['n_page_nonce_0001', 503],
      ['n_page_nonce_0001', 503],
      ['n_page_nonce_0001', 200],
    ]);
    expect(server.log.find((e) => e.payloadId === page2.payloadId)?.nonce).toBe(
      'n_page_nonce_0002',
    );
    // Both payloads are acknowledged: nothing is left to resend (the last plan id stays).
    await vi.waitFor(() =>
      expect([...storage.map.keys()].filter((key) => key.startsWith('nunchi:pending:'))).toEqual(
        [],
      ),
    );
  }, 15_000);
});

describe('collectors that wait for the interaction', () => {
  // Review finding sdk-core-r3-3: the collectors deferred to the interaction phase were in neither
  // the signals nor the skipped of the main payload, and the interaction payload had no skipped.
  it('are listed as skipped for user activation in the main payload', async () => {
    const { collect } = await newPage();
    const server = ingest({ collect: ['env.navigator', 'audio.live.props', 'audio.live.fft'] });
    const main = await collect({
      ...options('s_wait_00000001', server, page()),
      consentTier: 'T4',
      collectors: [navigator, liveProps, liveFft],
    });
    expect(main.status).toBe('sent');
    expect(main.report?.deferred.map((c) => c.id)).toEqual(['audio.live.props', 'audio.live.fft']);
    expect(server.payloads[0]?.signals.map((s) => s.id)).toEqual(['env.navigator']);
    expect(server.payloads[0]?.skipped).toEqual([
      { id: 'audio.live.props', reason: 'user-activation' },
      { id: 'audio.live.fft', reason: 'user-activation' },
    ]);
  });

  it('are listed in the interaction payload when the interaction gave no user activation', async () => {
    const { collect } = await newPage();
    const server = ingest({ collect: ['env.navigator', 'hw.pointer', 'audio.live.props'] });
    const tab = interactivePage(server);
    const interaction = interactionOutcome();
    const main = await collect({
      ...options('s_wait_00000002', server, tab.scope),
      consentTier: 'T2',
      interaction: { windowMs: 50 },
      onInteraction: interaction.onInteraction,
      collectors: [navigator, pointer, liveProps],
    });
    expect(main.status).toBe('sent');
    tab.interact(false);
    const outcome = await interaction.promise;
    expect(outcome.status).toBe('sent');
    const payload = server.payloads.find((p) => p.payloadId === outcome.payloadId);
    expect(payload).toMatchObject({ mode: 'delta', nonce: 'n_followup_1' });
    expect(payload?.signals.map((s) => s.id)).toEqual(['hw.pointer']);
    expect(payload?.skipped).toEqual([{ id: 'audio.live.props', reason: 'user-activation' }]);
  });
});

describe('the interaction payload of a page restored from the back/forward cache', () => {
  // Review finding sdk-core-r3-4: a beacon on pagehide fixed the first snapshot under the payload
  // id; after the restore the final collection was dropped, and onInteraction reported it as sent.
  async function restoredPage(
    sid: string,
    cookie: boolean,
    deferred: readonly Collector[] = [pageActivity(), liveProps],
  ) {
    const { collect } = await newPage();
    const server = ingest({ collect: ['env.navigator', ...deferred.map((c) => c.id)], cookie });
    const tab = interactivePage(server);
    const interaction = interactionOutcome();
    const main = await collect({
      ...options(sid, server, tab.scope),
      consentTier: 'T2',
      interaction: { windowMs: 20_000 },
      onInteraction: interaction.onInteraction,
      collectors: [navigator, ...deferred],
    });
    expect(main.status).toBe('sent');
    // The first interaction follows a link: pagehide sends the armed snapshot with a beacon, and
    // the page goes into the back/forward cache. Back on the page, the tab is hidden, which
    // closes the window.
    tab.interact(true);
    await vi.waitFor(() => {
      if (server.beacons === 0) tab.pagehide();
      expect(server.beacons).toBe(1);
    });
    tab.hide();
    return { server, outcome: await interaction.promise };
  }
  const readOf = (payload: CollectPayload | undefined) =>
    payload?.signals.find((s) => s.id === 'behavior.page-activity')?.raw as
      | { read: number }
      | undefined;

  it('sends the final collection as a further payload with the next nonce', async () => {
    const { server, outcome } = await restoredPage('s_bfcache_000001', true);
    expect(server.log.map((e) => [e.transport, e.mode, e.nonce, e.status])).toEqual([
      ['fetch', 'full', 'n_page_nonce_0001', 200],
      ['beacon', 'delta', 'n_followup_1', 200],
      ['fetch', 'delta', 'n_followup_1', 200],
      ['fetch', 'delta', 'n_followup_2', 200],
    ]);
    const [, snapshot, resent, final] = server.payloads;
    expect(resent?.payloadId).toBe(snapshot?.payloadId);
    expect(final?.payloadId).not.toBe(snapshot?.payloadId);
    expect(snapshot?.signals.map((s) => s.id)).toEqual(['behavior.page-activity']);
    expect(final?.signals.map((s) => s.id).sort()).toEqual([
      'audio.live.props',
      'behavior.page-activity',
    ]);
    expect(readOf(final)?.read).toBeGreaterThan(readOf(snapshot)?.read ?? Number.POSITIVE_INFINITY);
    expect(outcome).toMatchObject({ status: 'sent', payloadId: final?.payloadId });
    expect(outcome.report?.results).toEqual(final?.signals);
  });

  it('reports only the snapshot the beacon sent when no nonce is left for the final collection', async () => {
    // Without the session cookie the duplicate answer hands over no nonce.
    const { server, outcome } = await restoredPage('s_bfcache_000002', false);
    expect(server.log.map((e) => [e.transport, e.nonce, e.status])).toEqual([
      ['fetch', 'n_page_nonce_0001', 200],
      ['beacon', 'n_followup_1', 200],
      ['fetch', 'n_followup_1', 200],
    ]);
    const snapshot = server.payloads[1];
    expect(outcome).toMatchObject({ status: 'sent', payloadId: snapshot?.payloadId });
    expect(outcome.report?.results).toEqual(snapshot?.signals);
  });

  it('sends nothing more when the final collection found only what the beacon sent', async () => {
    const unchanged: Collector = {
      ...pointer,
      id: 'behavior.page-activity',
      stability: 'V',
      observe() {},
      collect: async () => ({ read: 1 }),
    };
    const { server, outcome } = await restoredPage('s_bfcache_000003', true, [unchanged]);
    expect(server.log.map((e) => [e.transport, e.nonce, e.status])).toEqual([
      ['fetch', 'n_page_nonce_0001', 200],
      ['beacon', 'n_followup_1', 200],
      ['fetch', 'n_followup_1', 200],
    ]);
    const snapshot = server.payloads[1];
    expect(outcome).toMatchObject({ status: 'sent', payloadId: snapshot?.payloadId });
    expect(outcome.report?.results).toEqual(snapshot?.signals);
  });
});
