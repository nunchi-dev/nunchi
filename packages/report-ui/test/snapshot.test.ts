import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { snapshotOptions, takeSnapshot } from '../scripts/snapshot.mjs';
import { readConfig } from '../src/config.js';
import { contentSecurityPolicy } from '../src/csp.js';
import type { Anomaly } from '../src/data/model.js';
import {
  PAGE_SIZE,
  SnapshotStatsSource,
  RELAY_UNAUTHORIZED as SOURCE_RELAY_UNAUTHORIZED,
  type StatsSnapshot,
  StatsSourceError,
} from '../src/data/source.js';
import {
  adminRelay,
  adminRelayMiddleware,
  loopbackAddress,
  loopbackHost,
  ownOrigin,
  RELAY_UNAUTHORIZED,
  relayPath,
} from '../src/dev-proxy.js';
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
      anomalies: true,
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

  it('reads the statistics with the stats token and the anomalies with the admin token', async () => {
    const server = fakeServer();
    await takeSnapshot({
      adminUrl: 'http://127.0.0.1:9443',
      token: 'a'.repeat(32),
      statsToken: 's'.repeat(32),
      anomalies: true,
      fetchImpl: server.fetchImpl,
      now,
    });
    const sent = server.calls.map(
      ([path, init]) =>
        [path, (init?.headers as Record<string, string> | undefined)?.authorization] as const,
    );
    expect(sent).toEqual([
      ['/v1/stats', `Bearer ${'s'.repeat(32)}`],
      ['/v1/anomalies?limit=100', `Bearer ${'a'.repeat(32)}`],
    ]);
  });

  it('stops at the anomaly cap and says so', async () => {
    const server = fakeServer();
    const snapshot = await takeSnapshot({
      adminUrl: 'http://127.0.0.1:9443',
      anomalies: true,
      maxAnomalies: 30,
      fetchImpl: server.fetchImpl,
      now,
    });
    expect(snapshot.anomalies).toEqual({ items: anomalies.slice(0, 30), truncated: true });
  });

  it('keeps no-stats as an empty state and leaves the anomalies out by default', async () => {
    const server = fakeServer({ stats: null });
    const snapshot = await takeSnapshot({
      adminUrl: 'http://127.0.0.1:9443',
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

  it('says where and why a request failed', async () => {
    const refused = (async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    await expect(
      takeSnapshot({ adminUrl: 'http://127.0.0.1:9443', fetchImpl: refused }),
    ).rejects.toThrow('GET http://127.0.0.1:9443/v1/stats: fetch failed (ECONNREFUSED)');
  });

  it('stops when the server repeats a cursor or pages nothing', async () => {
    const pager = (page: (cursor: string | null) => unknown) =>
      (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/stats') return json(stats);
        return json(page(url.searchParams.get('cursor')));
      }) as unknown as typeof fetch;
    const item = anomalies[0];
    await expect(
      takeSnapshot({
        adminUrl: 'http://127.0.0.1:9443',
        anomalies: true,
        fetchImpl: pager(() => ({ items: [item], next: 'same' })),
      }),
    ).rejects.toThrow(/repeated a cursor/);
    await expect(
      takeSnapshot({
        adminUrl: 'http://127.0.0.1:9443',
        anomalies: true,
        fetchImpl: pager(() => ({ items: [], next: 'more' })),
      }),
    ).rejects.toThrow(/empty page with a cursor/);
  });

  it('reads its settings from the environment, anomalies only on request', () => {
    const env = { NUNCHI_ADMIN_URL: ' http://127.0.0.1:9443 ', NUNCHI_ADMIN_TOKEN: ' tok ' };
    expect(snapshotOptions(['--out', 'x.json'], env)).toEqual({
      out: 'x.json',
      options: {
        adminUrl: 'http://127.0.0.1:9443',
        token: 'tok',
        statsToken: undefined,
        anomalies: false,
        maxAnomalies: 10_000,
      },
    });
    expect(snapshotOptions([], { ...env, NUNCHI_STATS_TOKEN: ' st ' }).options.statsToken).toBe(
      'st',
    );
    expect(snapshotOptions(['--with-anomalies'], env).options.anomalies).toBe(true);
    expect(() => snapshotOptions(['--no-anomalies'], env)).toThrow();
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

  it('ends only the aborted caller wait, not the shared load', async () => {
    let release: (response: Response) => void = () => undefined;
    const fetchImpl = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          expect(init?.signal).toBeUndefined();
          release = resolve;
        }),
    );
    const source = new SnapshotStatsSource('s.json', fetchImpl as unknown as typeof fetch);
    const first = new AbortController();
    const aborted = source.loadStats(first.signal);
    const kept = source.loadAnomalies({}, signal);
    first.abort(new DOMException('gone', 'AbortError'));
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    release(json(snapshot));
    expect((await kept).items).toEqual(anomalies.slice(0, PAGE_SIZE));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const late = new AbortController();
    late.abort(new DOMException('late', 'AbortError'));
    await expect(source.loadStats(late.signal)).rejects.toMatchObject({ name: 'AbortError' });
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

describe('adminRelay', () => {
  const TOKEN = 't'.repeat(40);
  const upstream = () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push([String(input), init]);
      return json({ ok: true });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };
  /** Runs the middleware on a request as a client sent it, before any normalisation. */
  const send = (
    middleware: ReturnType<typeof adminRelayMiddleware>,
    url: string,
    {
      method = 'GET',
      host = 'localhost:5173',
      peer = '127.0.0.1',
      origin,
    }: { method?: string; host?: string; peer?: string; origin?: string } = {},
  ) =>
    new Promise<{ status: number; body: string; next: boolean; headers: Record<string, string> }>(
      (resolve) => {
        const headers: Record<string, string> = {};
        const res = {
          statusCode: 200,
          headersSent: false,
          setHeader: (name: string, value: string) => {
            headers[name] = value;
          },
          end: (body?: Buffer | string) =>
            resolve({ status: res.statusCode, body: String(body ?? ''), next: false, headers }),
        };
        const req = {
          url,
          method,
          headers: { ...(host ? { host } : {}), ...(origin ? { origin } : {}) },
          socket: { remoteAddress: peer },
        } as unknown as IncomingMessage;
        middleware(req, res as unknown as ServerResponse, () =>
          resolve({ status: 0, body: '', next: true, headers }),
        );
      },
    );

  it('is off without NUNCHI_ADMIN_URL', () => {
    expect(adminRelay({}, '')).toBeNull();
    expect(adminRelay({ NUNCHI_ADMIN_URL: ' ' }, '/')).toBeNull();
  });

  it('needs the API on the page origin and an http(s) target', () => {
    expect(() => adminRelay({ NUNCHI_ADMIN_URL: 'http://127.0.0.1:9443' }, '')).toThrow(
      /NUNCHI_REPORT_API_BASE=\//,
    );
    expect(() => adminRelay({ NUNCHI_ADMIN_URL: 'ftp://127.0.0.1' }, '/')).toThrow(/http\(s\)/);
    expect(adminRelay({ NUNCHI_ADMIN_URL: 'http://127.0.0.1:9443' }, '/')?.apply).toBe('serve');
  });

  it('requests exactly the two endpoints, with the token and only their own parameters', async () => {
    const { calls, fetchImpl } = upstream();
    const relay = adminRelayMiddleware('http://127.0.0.1:9443', TOKEN, fetchImpl);
    const stats = await send(relay, '/v1/stats');
    expect(stats.status).toBe(200);
    expect(stats.body).toBe('{"ok":true}');
    expect(stats.headers['cache-control']).toBe('no-store');
    await send(relay, '/v1/anomalies?os=linux&limit=20&cursor=a%2Fb');
    await send(relay, '/v1/stats?minCount=10&fingerprint=browserFP');
    expect(calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:9443/v1/stats',
      'http://127.0.0.1:9443/v1/anomalies?os=linux&limit=20&cursor=a%2Fb',
      'http://127.0.0.1:9443/v1/stats?minCount=10&fingerprint=browserFP',
    ]);
    expect(calls[0]?.[1]?.headers).toEqual({
      accept: 'application/json',
      authorization: `Bearer ${TOKEN}`,
    });
    expect(calls[0]?.[1]?.redirect).toBe('manual');
  });

  it('answers 404 to every other path under the endpoints and sends nothing upstream', async () => {
    const { calls, fetchImpl } = upstream();
    const relay = adminRelayMiddleware('http://127.0.0.1:9443', TOKEN, fetchImpl);
    for (const url of [
      '/v1/stats/../../admin/v1/bundles',
      '/v1/anomalies/../../admin/v1/analysis/pending',
      '/v1/stats/%2e%2e/%2e%2e/admin/v1/analysis/pending',
      '/v1/stats/%2E%2E/admin/v1/bundles',
      '/v1/stats/',
      '/v1/stats%2f..%2fadmin',
      '/v1/statsX',
      '/v1/stats/./',
      '/v1/stats?from=2026-11-01&from=2026-11-02',
      '/v1/stats?os=linux',
      '/v1/anomalies?limit=1&admin=1',
    ]) {
      const answer = await send(relay, url);
      expect([url, answer.status, answer.next]).toEqual([url, 404, false]);
      expect(answer.headers['content-type']).toBe('application/problem+json');
    }
    expect(calls).toEqual([]);
  });

  it('answers only GETs from this machine, whatever Host another machine sends', async () => {
    const { calls, fetchImpl } = upstream();
    const relay = adminRelayMiddleware('http://127.0.0.1:9443', TOKEN, fetchImpl);
    for (const options of [
      { peer: '192.0.2.2' },
      { peer: '192.0.2.2', host: '127.0.0.1' },
      { peer: '::ffff:192.0.2.2' },
      { host: '192.0.2.1:5173' },
      { host: '' },
      { method: 'PUT' },
      { method: 'HEAD' },
      { method: 'POST' },
    ])
      expect((await send(relay, '/v1/stats', options)).status).toBe(404);
    expect(calls).toEqual([]);
    expect((await send(relay, '/v1/stats', { peer: '::1', host: '[::1]:5173' })).status).toBe(200);
    expect((await send(relay, '/v1/stats', { peer: '::ffff:127.0.0.1' })).status).toBe(200);
  });

  it("answers no page of another origin, such as another dev server's on localhost", async () => {
    // Vite's own CORS lets localhost origins read its answers; the relay must not hand them the
    // operator endpoints.
    const { calls, fetchImpl } = upstream();
    const relay = adminRelayMiddleware('http://127.0.0.1:9443', TOKEN, fetchImpl);
    for (const origin of [
      'http://localhost:3000',
      'http://127.0.0.1:5173',
      'null',
      'https://localhost:5173',
    ])
      expect((await send(relay, '/v1/stats', { origin })).status).toBe(404);
    expect(calls).toEqual([]);
    expect((await send(relay, '/v1/stats', { origin: 'http://localhost:5173' })).status).toBe(200);
    expect(ownOrigin(undefined, 'localhost:5173')).toBe(true);
    expect(ownOrigin('file://', 'localhost:5173')).toBe(false);
    expect(ownOrigin('https://localhost:5173', 'localhost:5173', true)).toBe(true);
  });

  it('uses the stats token for the statistics and the admin token for the anomalies', async () => {
    const { calls, fetchImpl } = upstream();
    const relay = adminRelayMiddleware(
      'http://127.0.0.1:9443',
      { admin: TOKEN, stats: 's'.repeat(32) },
      fetchImpl,
    );
    await send(relay, '/v1/stats');
    await send(relay, '/v1/anomalies');
    const statsOnly = adminRelayMiddleware(
      'http://127.0.0.1:9443',
      { stats: 's'.repeat(32) },
      fetchImpl,
    );
    await send(statsOnly, '/v1/anomalies');
    expect(
      calls.map(([, init]) => (init?.headers as Record<string, string> | undefined)?.authorization),
    ).toEqual([`Bearer ${'s'.repeat(32)}`, `Bearer ${TOKEN}`, undefined]);
  });

  it("turns the listener's 401 into 502: the page has no token to give the relay", async () => {
    const relay = adminRelayMiddleware(
      'http://127.0.0.1:9443',
      undefined,
      (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch,
    );
    const stats = await send(relay, '/v1/stats');
    expect(stats.status).toBe(502);
    expect(JSON.parse(stats.body).title).toContain('NUNCHI_STATS_TOKEN');
    const list = await send(relay, '/v1/anomalies');
    expect(list.status).toBe(502);
    expect(JSON.parse(list.body).title).toContain('NUNCHI_ADMIN_TOKEN');
    // The page reads the code, so the two copies of it must agree.
    expect(JSON.parse(list.body).code).toBe(RELAY_UNAUTHORIZED);
    expect(SOURCE_RELAY_UNAUTHORIZED).toBe(RELAY_UNAUTHORIZED);
  });

  it('leaves the rest to Vite', async () => {
    const { calls, fetchImpl } = upstream();
    const relay = adminRelayMiddleware('http://127.0.0.1:9443', TOKEN, fetchImpl);
    for (const url of ['/', '/index.html', '/admin/v1/bundles', '/v1/bundles', '/src/main.ts'])
      expect((await send(relay, url)).next).toBe(true);
    expect(calls).toEqual([]);
  });

  it('turns redirects and failures of the admin listener into 502', async () => {
    const redirect = adminRelayMiddleware(
      'http://127.0.0.1:9443',
      TOKEN,
      (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://elsewhere.invalid/' },
        })) as unknown as typeof fetch,
    );
    expect((await send(redirect, '/v1/stats')).status).toBe(502);
    const down = adminRelayMiddleware('http://127.0.0.1:9443', TOKEN, (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch);
    expect((await send(down, '/v1/stats')).status).toBe(502);
  });

  it('passes the listener answer and status through', async () => {
    const relay = adminRelayMiddleware('http://127.0.0.1:9443', undefined, (async () =>
      noStats()) as unknown as typeof fetch);
    const answer = await send(relay, '/v1/stats');
    expect(answer.status).toBe(404);
    expect(answer.headers['content-type']).toBe('application/problem+json');
    expect(JSON.parse(answer.body).code).toBe('no-stats');
  });

  it('keeps an endpoint path as sent', () => {
    expect(relayPath('/v1/stats')).toBe('/v1/stats');
    expect(relayPath('/v1/stats?')).toBe('/v1/stats');
    expect(relayPath('/v1/anomalies?kind=bot&severity=high')).toBe(
      '/v1/anomalies?kind=bot&severity=high',
    );
    expect(relayPath('/v1/stats/..')).toBeNull();
    expect(relayPath('/V1/stats')).toBeNull();
    expect(relayPath('/v1/stats#x')).toBeNull();
    expect(relayPath('/v1/anomalies?__proto__=1')).toBeNull();
    expect(relayPath('/constructor')).toBeNull();
    expect(relayPath(undefined)).toBeNull();
  });

  it('knows loopback peer addresses', () => {
    for (const address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1'])
      expect(loopbackAddress(address)).toBe(true);
    for (const address of [undefined, '', '10.0.0.1', '::ffff:10.0.0.1', '::2', '0.0.0.0'])
      expect(loopbackAddress(address)).toBe(false);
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
