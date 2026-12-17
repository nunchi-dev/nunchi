import type { IncomingMessage } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { takeSnapshot } from '../scripts/snapshot.mjs';
import { readConfig } from '../src/config.js';
import { contentSecurityPolicy } from '../src/csp.js';
import type { Anomaly } from '../src/data/model.js';
import {
  PAGE_SIZE,
  SnapshotStatsSource,
  type StatsSnapshot,
  StatsSourceError,
} from '../src/data/source.js';
import { adminProxy, loopbackHost, OPERATOR_PATHS } from '../src/dev-proxy.js';
import { syntheticAnomalies, syntheticStats } from '../src/mock/synthetic.js';

const signal = new AbortController().signal;
const stats = syntheticStats({ seed: 2 });
const anomalies: Anomaly[] = syntheticAnomalies(stats, 45, 2);
const json = (body: unknown, status = 200, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
const noStats = () =>
  json(
    { type: 'about:blank', title: 'no statistics', status: 404, code: 'no-stats' },
    404,
    'application/problem+json',
  );

/** The admin listener's operator endpoints over these anomalies, paged by `limit` and `cursor`. */
function fakeServer(options: { stats?: unknown; status?: number } = {}) {
  const calls: [string, RequestInit | undefined][] = [];
  const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push([url.pathname + url.search, init]);
    if (options.status)
      return json({ code: 'unauthorized' }, options.status, 'application/problem+json');
    if (url.pathname === '/v1/stats')
      return options.stats === null ? noStats() : json(options.stats ?? stats);
    const limit = Number(url.searchParams.get('limit'));
    const start = Number(url.searchParams.get('cursor') ?? 0);
    const end = Math.min(start + limit, anomalies.length);
    return json({
      items: anomalies.slice(start, end),
      next: end < anomalies.length ? String(end) : null,
    });
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe('takeSnapshot', () => {
  const now = () => new Date('2026-12-18T01:02:03.000Z');

  it('saves the statistics and every page of anomalies, with the token', async () => {
    const server = fakeServer();
    const snapshot = await takeSnapshot({
      adminUrl: 'http://127.0.0.1:9443/ignored/path',
      token: 'a'.repeat(32),
      fetchImpl: server.fetchImpl,
      now,
    });
    expect(snapshot).toEqual({
      snapshotVersion: 1,
      takenAt: '2026-12-18T01:02:03.000Z',
      stats,
      anomalies: { items: anomalies, truncated: false },
    });
    expect(server.calls.map(([path]) => path)).toEqual(['/v1/stats', '/v1/anomalies?limit=100']);
    const headers = server.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${'a'.repeat(32)}`);
  });

  it('stops at the anomaly cap and says so', async () => {
    const server = fakeServer();
    const snapshot = await takeSnapshot({
      adminUrl: 'http://127.0.0.1:9443',
      maxAnomalies: 30,
      fetchImpl: server.fetchImpl,
      now,
    });
    expect(snapshot.anomalies).toEqual({ items: anomalies.slice(0, 30), truncated: true });
  });

  it('keeps no-stats as an empty state and can leave the anomalies out', async () => {
    const server = fakeServer({ stats: null });
    const snapshot = await takeSnapshot({
      adminUrl: 'http://127.0.0.1:9443',
      anomalies: false,
      fetchImpl: server.fetchImpl,
      now,
    });
    expect(snapshot.stats).toBeNull();
    expect(snapshot.anomalies).toBeNull();
    expect(server.calls).toHaveLength(1);
  });

  it('refuses answers that break the schema, and failed requests', async () => {
    await expect(
      takeSnapshot({
        adminUrl: 'http://127.0.0.1:9443',
        fetchImpl: fakeServer({ stats: { statsVersion: 1 } }).fetchImpl,
      }),
    ).rejects.toThrow(/does not follow the report-stats schema/);
    await expect(
      takeSnapshot({
        adminUrl: 'http://127.0.0.1:9443',
        fetchImpl: fakeServer({ status: 401 }).fetchImpl,
      }),
    ).rejects.toThrow(/401 unauthorized.*NUNCHI_ADMIN_TOKEN/);
    await expect(takeSnapshot({ adminUrl: '' })).rejects.toThrow(/NUNCHI_ADMIN_URL/);
    await expect(takeSnapshot({ adminUrl: 'file:///etc/passwd' })).rejects.toThrow(/http\(s\)/);
  });
});

describe('SnapshotStatsSource', () => {
  const snapshot: StatsSnapshot = {
    snapshotVersion: 1,
    takenAt: '2026-12-18T01:02:03.000Z',
    stats,
    anomalies: { items: anomalies, truncated: false },
  };

  it('fetches the file once and pages the anomalies like the API', async () => {
    const fetchImpl = vi.fn(async () => json(snapshot));
    const source = new SnapshotStatsSource('snapshot.json', fetchImpl as unknown as typeof fetch);
    expect(source.kind).toBe('snapshot');
    expect(await source.loadStats(signal)).toEqual(stats);
    const first = await source.loadAnomalies({}, signal);
    expect(first.items).toEqual(anomalies.slice(0, PAGE_SIZE));
    expect(first.next).toBe(String(PAGE_SIZE));
    const os = anomalies[0]?.os ?? 'linux';
    const filtered = await source.loadAnomalies({ os }, signal);
    expect(filtered.items.every((a) => a.os === os)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(source.snapshot?.takenAt).toBe(snapshot.takenAt);
  });

  it('answers no-stats for a snapshot without statistics, and an empty list without anomalies', async () => {
    const empty = { ...snapshot, stats: null, anomalies: null };
    const source = new SnapshotStatsSource('s.json', (async () =>
      json(empty)) as unknown as typeof fetch);
    const error = await source.loadStats(signal).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StatsSourceError);
    expect(error).toMatchObject({ status: 404, code: 'no-stats' });
    expect(await source.loadAnomalies({}, signal)).toEqual({ items: [], next: null });
  });

  it('fails on a missing file or another document, and tries again later', async () => {
    let answer = json({}, 404);
    const source = new SnapshotStatsSource(
      's.json',
      (async () => answer) as unknown as typeof fetch,
    );
    await expect(source.loadStats(signal)).rejects.toMatchObject({ status: 404, code: null });
    answer = json({ hello: 1 });
    await expect(source.loadStats(signal)).rejects.toThrow(/snapshotVersion/);
    answer = json(snapshot);
    expect(await source.loadStats(signal)).toEqual(stats);
  });
});

describe('snapshot configuration', () => {
  it('reads the snapshot URL and allows its host in the CSP', () => {
    expect(readConfig({ NUNCHI_REPORT_SNAPSHOT_URL: ' snapshot.json ' }).snapshotUrl).toBe(
      'snapshot.json',
    );
    expect(contentSecurityPolicy('', 'snapshot.json')).toBe(contentSecurityPolicy(''));
    expect(contentSecurityPolicy('', 'https://files.example/s.json')).toContain(
      "connect-src 'self' https://files.example;",
    );
    expect(() => readConfig({ NUNCHI_REPORT_SNAPSHOT_URL: 'javascript:1' })).toThrow(
      /NUNCHI_REPORT_SNAPSHOT_URL/,
    );
    expect(() =>
      readConfig({ NUNCHI_REPORT_API_BASE: '/', NUNCHI_REPORT_SNAPSHOT_URL: 'snapshot.json' }),
    ).toThrow(/not both/);
  });
});

describe('adminProxy', () => {
  const request = (method: string, host?: string) =>
    ({ method, headers: host ? { host } : {} }) as IncomingMessage;

  it('is off without NUNCHI_ADMIN_URL', () => {
    expect(adminProxy({}, '')).toBeNull();
    expect(adminProxy({ NUNCHI_ADMIN_URL: ' ' }, '/')).toBeNull();
  });

  it('forwards the operator endpoints with the token, to loopback GETs only', () => {
    const proxy = adminProxy(
      { NUNCHI_ADMIN_URL: 'http://127.0.0.1:9443/x', NUNCHI_ADMIN_TOKEN: ' secret ' },
      '/',
    );
    expect(Object.keys(proxy ?? {})).toEqual([...OPERATOR_PATHS]);
    const entry = proxy?.['/v1/stats'];
    expect(entry?.target).toBe('http://127.0.0.1:9443');
    expect(entry?.headers).toEqual({ authorization: 'Bearer secret' });
    const bypass = entry?.bypass;
    expect(bypass?.(request('GET', 'localhost:5173'), undefined, entry ?? {})).toBeUndefined();
    expect(bypass?.(request('GET', '192.168.1.20:5173'), undefined, entry ?? {})).toBe(false);
    expect(bypass?.(request('PUT', 'localhost:5173'), undefined, entry ?? {})).toBe(false);
    expect(bypass?.(request('GET'), undefined, entry ?? {})).toBe(false);
    expect(
      adminProxy({ NUNCHI_ADMIN_URL: 'http://127.0.0.1:9443' }, '/')?.['/v1/stats']?.headers,
    ).toBeUndefined();
  });

  it('needs the API on the page origin and an http(s) target', () => {
    expect(() => adminProxy({ NUNCHI_ADMIN_URL: 'http://127.0.0.1:9443' }, '')).toThrow(
      /NUNCHI_REPORT_API_BASE=\//,
    );
    expect(() => adminProxy({ NUNCHI_ADMIN_URL: 'ftp://127.0.0.1' }, '/')).toThrow(/http\(s\)/);
  });

  it('knows loopback hosts the way the admin listener does', () => {
    for (const host of ['localhost', 'LOCALHOST:5173', '127.0.0.1:4173', '127.9.8.7', '[::1]:5173'])
      expect(loopbackHost(host)).toBe(true);
    for (const host of [
      undefined,
      '',
      'localhost.example',
      '10.0.0.1:5173',
      '[::2]',
      '127.0.0.1.nip.io',
    ])
      expect(loopbackHost(host)).toBe(false);
  });
});
