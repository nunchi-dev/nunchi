import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Collection } from '../src/data/collection.js';
import { LiveDataSource } from '../src/data/live-source.js';
import { REPORT_LAYERS, type VisitorReport } from '../src/data/model.js';
import { SampleDataSource } from '../src/data/sample-source.js';
import { DataSourceError } from '../src/data/source.js';
import {
  generateReport,
  generateRevisitResult,
  keptBriefly,
  NOTHING_STORED,
} from '../src/mock/generate.js';
import { stubLocks } from './locks.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const ZERO_DELAYS = { network: 0, browser: 0, verdicts: 0, uniqueness: 0, adapters: 0 };

describe('SampleDataSource', () => {
  const source = (now = () => NOW) =>
    new SampleDataSource({ persona: 'windows-chrome', seed: 3, delays: ZERO_DELAYS, now });

  it('delivers the layers one after another and resolves with the complete report', async () => {
    const updates: VisitorReport[] = [];
    const report = await source().loadReport((r) => updates.push(r), new AbortController().signal);
    expect(updates).toHaveLength(REPORT_LAYERS.length);
    expect(updates[0]?.network).not.toBeNull();
    expect(updates[0]?.browser).toBeNull();
    expect(report.adapters).not.toBeNull();
    expect(report.source).toBe('sample');
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(source().loadReport(() => {}, controller.signal)).rejects.toMatchObject({
      code: 'aborted',
    });
  });

  it('keeps a visit for an hour, then tracks contribution, re-visit tests and deletion', async () => {
    const s = source();
    const report = await s.loadReport(() => {}, new AbortController().signal);
    expect(report.storage).toEqual(keptBriefly(NOW));
    expect(report.storage.retainUntil).toBe('2026-12-02T11:00:00.000Z');

    const contributing = await s.setContribution(true);
    expect(contributing).toMatchObject({ stored: true, contributing: true });
    expect(contributing.retainUntil).toBe('2027-01-01T10:00:00.000Z');

    const test = await s.startRevisitTest();
    expect(new Date(test.expiresAt).getTime() - new Date(test.createdAt).getTime()).toBe(900_000);
    expect(await s.setContribution(false)).toMatchObject({
      stored: true,
      contributing: false,
      retainUntil: '2026-12-02T11:00:00.000Z',
    });

    expect(await s.deleteResults()).toEqual(NOTHING_STORED);
  });

  it('never keeps a visit longer than its hour unless the visitor contributes', async () => {
    let now = NOW;
    const s = source(() => now);
    now = new Date(NOW.getTime() + 55 * 60_000);
    const test = await s.startRevisitTest();
    expect(test.expiresAt).toBe('2026-12-02T11:00:00.000Z');
    await s.setContribution(true);
    now = new Date(NOW.getTime() + 2 * 3_600_000);
    // Past its hour the answer still shows the visit, ending at that hour; the next retention
    // sweep deletes it, so the session is gone from then on.
    expect(await s.setContribution(false)).toEqual(keptBriefly(NOW));
    await expect(s.startRevisitTest()).rejects.toMatchObject({ code: 'not-found' });
  });

  it('reaches the contributions of earlier visits when opting out or deleting', async () => {
    const earlier = { sessions: 2, retainUntil: '2026-12-20T08:00:00.000Z' };
    const returning = () =>
      new SampleDataSource({
        persona: 'windows-chrome',
        seed: 3,
        delays: ZERO_DELAYS,
        now: () => NOW,
        earlierContributions: earlier,
      });

    // A new session of a returning contributor is not contributed, but shows what still is.
    const s = returning();
    const report = await s.loadReport(() => {}, new AbortController().signal);
    expect(report.storage).toEqual({ ...keptBriefly(NOW), earlierContributions: earlier });

    // Contributing this visit too keeps the earlier contributions.
    expect(await s.setContribution(true)).toMatchObject({
      contributing: true,
      earlierContributions: earlier,
    });

    // Opting out withdraws them all, not only this session.
    expect(await s.setContribution(false)).toEqual(keptBriefly(NOW));

    // Deleting removes them too, even when this session never contributed.
    expect(await returning().deleteResults()).toEqual(NOTHING_STORED);
  });

  it('has no session after a deletion, like the server', async () => {
    const s = source();
    await s.loadReport(() => {}, new AbortController().signal);
    await s.deleteResults();
    await expect(s.setContribution(true)).rejects.toMatchObject({ code: 'not-found' });
    await expect(s.setContribution(false)).rejects.toMatchObject({ code: 'not-found' });
    await expect(s.startRevisitTest()).rejects.toMatchObject({ code: 'not-found' });
    await expect(s.checkRevisit('rt_abcdefgh')).rejects.toMatchObject({ code: 'not-found' });
    // Deleting again answers the same.
    expect(await s.deleteResults()).toEqual(NOTHING_STORED);
  });

  it('keeps the objects of the layers that arrived earlier', async () => {
    const updates: VisitorReport[] = [];
    await source().loadReport((r) => updates.push(r), new AbortController().signal);
    const [first, second, last] = [updates[0], updates[1], updates.at(-1)];
    expect(second?.network).toBe(first?.network);
    expect(last?.browser).toBe(second?.browser);
    expect(last?.storage).toBe(first?.storage);
  });

  it('compares a re-visit and refuses an expired test', async () => {
    let now = NOW;
    const s = source(() => now);
    const test = await s.startRevisitTest();
    now = new Date(NOW.getTime() + 90_000);
    const result = await s.checkRevisit(test.testId);
    expect(result.elapsedSeconds).toBe(90);
    expect(result.outcome).toBe('same-visitor');
    now = new Date(NOW.getTime() + 16 * 60_000);
    await expect(s.checkRevisit(test.testId)).rejects.toMatchObject({ code: 'expired' });
  });

  it('shows the payload that a page would send, and that nothing was sent', async () => {
    const states: Collection[] = [];
    await source().loadReport(
      () => {},
      new AbortController().signal,
      (state) => states.push(state),
    );
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ phase: 'sample', sent: [{ kind: 'payload', answer: null }] });
    expect(states[0]?.sent[0]?.json).toContain('"env.navigator"');
  });
});

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function fakeFetch(responses: readonly (Response | Error)[]) {
  const calls: Call[] = [];
  let i = 0;
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses[Math.min(i++, responses.length - 1)];
    if (next instanceof Error) throw next;
    return next?.clone() ?? new Response(null, { status: 500 });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** What `POST /session` answers. */
const SESSION = { sid: 's_8f2c41d0a7e94b1c', nonce: 'n_3b7e19c25d4f8a60', replaced: [] };
const ofSession = (report: VisitorReport): VisitorReport => ({ ...report, sessionId: SESSION.sid });

describe('LiveDataSource', () => {
  beforeEach(() => {
    stubLocks();
  });

  const noSleep = async () => {};

  it('polls the report until every layer has arrived and reports only changes', async () => {
    const partial = ofSession(generateReport('android-chrome', { layers: ['network'] }));
    const complete = ofSession(generateReport('android-chrome'));
    const { fetch, calls } = fakeFetch([
      json(SESSION),
      json(partial),
      json(partial),
      json(complete),
    ]);
    const collect = vi.fn(async () => {});
    const source = new LiveDataSource({
      apiBase: 'https://api.example/base/',
      fetch,
      sleep: noSleep,
      collect,
    });
    const updates: VisitorReport[] = [];
    const report = await source.loadReport((r) => updates.push(r), new AbortController().signal);
    expect(report).toEqual(complete);
    expect(updates).toHaveLength(2);
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      'POST https://api.example/base/session',
      'GET https://api.example/base/v1/report',
      'GET https://api.example/base/v1/report',
      'GET https://api.example/base/v1/report',
    ]);
    expect(calls.every((c) => c.init.credentials === 'include')).toBe(true);
    expect(collect).toHaveBeenCalledOnce();
  });

  it('ignores answers that differ only in generatedAt, and keeps unchanged layers', async () => {
    const partial = generateReport('android-chrome', { layers: ['network'] });
    const browser = generateReport('android-chrome', { layers: ['network', 'browser'] });
    // The server stamps every answer anew.
    const at = (report: VisitorReport, ms: number) =>
      json({ ...report, generatedAt: new Date(NOW.getTime() + ms).toISOString() });
    const { fetch } = fakeFetch([
      json({}),
      at(partial, 0),
      at(partial, 400),
      at(partial, 800),
      at(browser, 1200),
      at(browser, 1600),
    ]);
    const source = new LiveDataSource({ apiBase: '/api', fetch, sleep: noSleep, maxWaitMs: 50 });
    const updates: VisitorReport[] = [];
    const started = Date.now();
    const report = await source.loadReport((r) => updates.push(r), new AbortController().signal);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(updates.map((r) => r.browser === null)).toEqual([true, false]);
    // The network layer did not change: the second update keeps the first one's objects.
    expect(updates[1]?.network).toBe(updates[0]?.network);
    expect(updates[1]?.storage).toBe(updates[0]?.storage);
    expect(report.network).toBe(updates[0]?.network);
  });

  it('opens the session once, and collects for it after the first report', async () => {
    const complete = ofSession(generateReport('android-chrome'));
    const { fetch, calls } = fakeFetch([json(SESSION), json(complete)]);
    const order: string[] = [];
    const collect = vi.fn(async () => {
      order.push(calls.map((c) => `${c.init.method} ${c.url}`).join(', '));
    });
    const source = new LiveDataSource({ apiBase: '/api', fetch, sleep: noSleep, collect });
    await source.loadReport(() => {}, new AbortController().signal);
    await source.loadReport(() => {}, new AbortController().signal);
    expect(calls.filter((c) => c.url === '/api/session')).toHaveLength(1);
    // The report proves that the browser keeps the session's cookie: the visitor can see what the
    // page is about to send, and delete it.
    expect(order[0]).toBe('POST /api/session, GET /api/v1/report');
    expect(collect.mock.calls[0]).toMatchObject([SESSION, {}]);
  });

  it('waits out a rate limit while polling, within the deadline', async () => {
    const partial = generateReport('android-chrome', { layers: ['network'] });
    const complete = generateReport('android-chrome');
    const limited = new Response('{}', { status: 429, headers: { 'retry-after': '2' } });
    const { fetch } = fakeFetch([json({}), json(partial), limited, json(complete)]);
    const sleep = vi.fn(async () => {});
    const source = new LiveDataSource({ apiBase: '/api', fetch, sleep });
    const report = await source.loadReport(() => {}, new AbortController().signal);
    expect(report).toEqual(complete);
    expect(sleep).toHaveBeenCalledWith(2000, expect.anything());
  });

  it('gives up when a rate limit outlasts the deadline, with what has arrived', async () => {
    const partial = generateReport('android-chrome', { layers: ['network'] });
    const limited = new Response('{}', { status: 429, headers: { 'retry-after': '60' } });
    const { fetch } = fakeFetch([json({}), json(partial), limited]);
    const source = new LiveDataSource({ apiBase: '/api', fetch, sleep: noSleep, maxWaitMs: 5_000 });
    const updates: VisitorReport[] = [];
    const loading = source.loadReport((r) => updates.push(r), new AbortController().signal);
    await expect(loading).rejects.toMatchObject({ code: 'rate-limited', retryAfterMs: 60_000 });
    expect(updates).toEqual([partial]);
  });

  it('keeps the partial report when the server stays incomplete past the deadline', async () => {
    const partial = generateReport('android-chrome', { layers: ['network', 'browser'] });
    const { fetch } = fakeFetch([json(partial)]);
    const source = new LiveDataSource({ apiBase: '/api', fetch, sleep: noSleep, maxWaitMs: 0 });
    const report = await source.loadReport(() => {}, new AbortController().signal);
    expect(report.verdicts).toBeNull();
  });

  it('sends the documented requests for consent, deletion and re-visit tests', async () => {
    const { fetch, calls } = fakeFetch([
      json({ ...keptBriefly(NOW), contributing: true }),
      json(NOTHING_STORED),
      json(
        { testId: 'rt_abcdefgh', createdAt: NOW.toISOString(), expiresAt: NOW.toISOString() },
        201,
      ),
      json(generateRevisitResult('windows-chrome', 'rt_abcdefgh', 5)),
    ]);
    const source = new LiveDataSource({ apiBase: '/api', fetch });
    await source.setContribution(true);
    await source.deleteResults();
    await source.startRevisitTest();
    await source.checkRevisit('rt_abcdefgh');
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      'PUT /api/v1/report/contribution',
      'DELETE /api/v1/report',
      'POST /api/v1/revisit-tests',
      'GET /api/v1/revisit-tests/rt_abcdefgh/result',
    ]);
    expect(calls[0]?.init.body).toBe('{"contribute":true}');
    // DELETE has no body but still says JSON, which the server's CSRF check requires.
    expect(calls[1]?.init.body).toBeUndefined();
    expect(calls[1]?.init.headers).toMatchObject({ 'content-type': 'application/json' });
    expect(calls[3]?.init.headers).not.toHaveProperty('content-type');
  });

  it.each([
    [404, 'not-found'],
    [410, 'expired'],
    [409, 'not-ready'],
    [429, 'rate-limited'],
    [503, 'server'],
  ] as const)('maps HTTP %i to %s', async (status, code) => {
    const { fetch } = fakeFetch([new Response('{}', { status })]);
    const source = new LiveDataSource({ apiBase: '/api', fetch });
    await expect(source.checkRevisit('rt_abcdefgh')).rejects.toMatchObject({ code });
  });

  it('reports an abort that breaks the body read as aborted', async () => {
    const controller = new AbortController();
    const fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/session')) return new Response(null, { status: 204 });
      // The headers arrive; the body is still streaming when the page stops loading.
      const body = new ReadableStream({
        start(stream) {
          controller.signal.addEventListener('abort', () =>
            stream.error(new DOMException('The operation was aborted.', 'AbortError')),
          );
        },
      });
      queueMicrotask(() => controller.abort());
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    const source = new LiveDataSource({ apiBase: '/api', fetch, sleep: noSleep });
    await expect(source.loadReport(() => {}, controller.signal)).rejects.toMatchObject({
      code: 'aborted',
    });
  });

  it('reports a body that is not JSON as a server failure', async () => {
    const { fetch } = fakeFetch([new Response('<html>Bad gateway</html>', { status: 200 })]);
    const error = await new LiveDataSource({ apiBase: '/api', fetch })
      .setContribution(true)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataSourceError);
    expect(error).toMatchObject({ code: 'server' });
  });

  it('reports network failures', async () => {
    const { fetch } = fakeFetch([new TypeError('Failed to fetch')]);
    const error = await new LiveDataSource({ apiBase: '/api', fetch })
      .deleteResults()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataSourceError);
    expect(error).toMatchObject({ code: 'network', message: 'Failed to fetch' });
  });
});
