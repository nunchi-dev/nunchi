import { describe, expect, it, vi } from 'vitest';
import { LiveDataSource } from '../src/data/live-source.js';
import { REPORT_LAYERS, type VisitorReport } from '../src/data/model.js';
import { SampleDataSource } from '../src/data/sample-source.js';
import { DataSourceError } from '../src/data/source.js';
import { generateReport, generateRevisitResult, NOTHING_STORED } from '../src/mock/generate.js';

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

  it('stores nothing by default, then tracks contribution, re-visit tests and deletion', async () => {
    const s = source();
    const report = await s.loadReport(() => {}, new AbortController().signal);
    expect(report.storage).toEqual(NOTHING_STORED);

    const contributing = await s.setContribution(true);
    expect(contributing).toMatchObject({ stored: true, contributing: true });
    expect(contributing.retainUntil).toBe('2027-01-01T10:00:00.000Z');

    const test = await s.startRevisitTest();
    expect(new Date(test.expiresAt).getTime() - new Date(test.createdAt).getTime()).toBe(900_000);
    expect((await s.setContribution(false)).stored).toBe(true);

    expect(await s.deleteResults()).toEqual(NOTHING_STORED);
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

  it('exposes the raw payload it would have sent', () => {
    expect(
      source()
        .rawPayload()
        .signals.map((s) => s.id),
    ).toContain('env.navigator');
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

describe('LiveDataSource', () => {
  const noSleep = async () => {};

  it('polls the report until every layer has arrived and reports only changes', async () => {
    const partial = generateReport('android-chrome', { layers: ['network'] });
    const complete = generateReport('android-chrome');
    const { fetch, calls } = fakeFetch([json(partial), json(partial), json(complete)]);
    const collect = vi.fn(async () => null);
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
    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe('https://api.example/base/v1/report');
    expect(calls[0]?.init.credentials).toBe('include');
    expect(collect).toHaveBeenCalledOnce();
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
      json({ ...NOTHING_STORED, stored: true, contributing: true }),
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
  });

  it.each([
    [404, 'not-found'],
    [410, 'expired'],
    [429, 'rate-limited'],
    [503, 'server'],
  ] as const)('maps HTTP %i to %s', async (status, code) => {
    const { fetch } = fakeFetch([new Response('{}', { status })]);
    const source = new LiveDataSource({ apiBase: '/api', fetch });
    await expect(source.checkRevisit('rt_abcdefgh')).rejects.toMatchObject({ code });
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
