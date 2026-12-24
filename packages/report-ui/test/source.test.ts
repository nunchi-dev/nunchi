import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config.js';
import { contentSecurityPolicy } from '../src/csp.js';
import {
  LiveStatsSource,
  NOT_SHARED,
  PAGE_SIZE,
  SampleStatsSource,
  StatsSourceError,
} from '../src/data/source.js';
import { en } from '../src/i18n/en.js';
import { detectLocale } from '../src/i18n/index.js';
import { ko } from '../src/i18n/ko.js';
import { SAMPLE_SIGNALS } from '../src/mock/synthetic.js';

const signal = new AbortController().signal;

describe('SampleStatsSource', () => {
  const source = new SampleStatsSource({ seed: 1 });

  // The full sample (about 14,500 browsers) takes seconds on a busy machine; compute it once here,
  // with room to spare, so that no test below runs into the default 5-second limit.
  beforeAll(() => source.loadStats(), 60_000);

  it('computes the statistics once', async () => {
    const first = await source.loadStats();
    expect(await source.loadStats()).toBe(first);
    expect(first.source).toBe('sample');
  });

  it('filters and pages anomalies', async () => {
    const page = await source.loadAnomalies({ os: 'windows' });
    expect(page.items).toHaveLength(PAGE_SIZE);
    expect(page.items.every((a) => a.os === 'windows')).toBe(true);
    expect(page.next).toBe(String(PAGE_SIZE));
    const second = await source.loadAnomalies({ os: 'windows', cursor: page.next ?? '' });
    expect(second.items[0]).not.toEqual(page.items[0]);
    const high = await source.loadAnomalies({ severity: 'high', kind: 'spoofing' });
    expect(high.items.every((a) => a.severity === 'high' && a.kind === 'spoofing')).toBe(true);
  });
});

describe('LiveStatsSource', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it('requests the documented endpoints without cookies', async () => {
    const fetchImpl = vi.fn(async () => json({ items: [], next: null }));
    const source = new LiveStatsSource(
      'https://stats.example/api/',
      fetchImpl as unknown as typeof fetch,
      'https://stats.example/dashboard/',
    );
    await source.loadAnomalies({ os: 'macos', severity: 'high', cursor: '40' }, signal);
    await source.loadStats(signal);
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url]) => url)).toEqual([
      'https://stats.example/api/v1/anomalies?os=macos&severity=high&cursor=40',
      'https://stats.example/api/v1/stats',
    ]);
    // A server that shares /v1/stats with other origins sends no Allow-Credentials, so a request
    // with cookies would come back unreadable.
    expect(calls.every(([, init]) => init.credentials === 'omit')).toBe(true);
    expect(calls[1]?.[1].headers).toEqual({ accept: 'application/json' });
  });

  it('sends the token as a bearer token, and drops a blank one', async () => {
    const fetchImpl = vi.fn(async () => json({}));
    const source = new LiveStatsSource('/api', fetchImpl as unknown as typeof fetch);
    source.setToken('  s3cret ');
    expect(source.hasToken).toBe(true);
    await source.loadStats(signal);
    source.setToken('   ');
    expect(source.hasToken).toBe(false);
    await source.loadStats(signal);
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([, init]) => init.headers)).toEqual([
      { accept: 'application/json', authorization: 'Bearer s3cret' },
      { accept: 'application/json' },
    ]);
  });

  it('asks another origin for statistics only, never for the anomaly list', async () => {
    const fetchImpl = vi.fn(async () => json({}));
    const page = 'https://dash.example/';
    for (const base of ['https://stats.example', '//stats.example/api', 'http://dash.example']) {
      const source = new LiveStatsSource(base, fetchImpl as unknown as typeof fetch, page);
      expect(source.crossOrigin).toBe(true);
      expect(source.anomaliesShared).toBe(false);
      await expect(source.loadAnomalies({}, signal)).rejects.toMatchObject({ code: NOT_SHARED });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    for (const base of ['/', '/api', 'https://dash.example/api']) {
      expect(
        new LiveStatsSource(base, fetchImpl as unknown as typeof fetch, page).crossOrigin,
      ).toBe(false);
    }
  });

  it('carries the problem code of a failure, and none for a plain answer', async () => {
    const problem = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/problem+json' },
      });
    const noStats = new LiveStatsSource('/api', (async () =>
      problem(404, {
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        code: 'no-stats',
      })) as unknown as typeof fetch);
    await expect(noStats.loadStats(signal)).rejects.toMatchObject({
      status: 404,
      code: 'no-stats',
    });
    const plain = new LiveStatsSource(
      '/api',
      (async () => new Response('404 page not found', { status: 404 })) as unknown as typeof fetch,
    );
    await expect(plain.loadStats(signal)).rejects.toMatchObject({ status: 404, code: null });
    const broken = new LiveStatsSource(
      '/api',
      (async () =>
        new Response('{', {
          status: 404,
          headers: { 'content-type': 'application/problem+json' },
        })) as unknown as typeof fetch,
    );
    await expect(broken.loadStats(signal)).rejects.toMatchObject({ status: 404, code: null });
  });

  it('reports HTTP and network failures', async () => {
    const failing = new LiveStatsSource('/api', (async () =>
      json({}, 403)) as unknown as typeof fetch);
    await expect(failing.loadStats(signal)).rejects.toMatchObject({ status: 403 });
    const offline = new LiveStatsSource('/api', (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch);
    await expect(offline.loadStats(signal)).rejects.toBeInstanceOf(StatsSourceError);
  });
});

/** Keys and function arities, so that a missing translation fails the test. */
function shape(value: unknown, path = ''): string[] {
  if (typeof value === 'function') return [`${path}()${value.length}`];
  if (value && typeof value === 'object')
    return Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([key, inner]) => shape(inner, `${path}.${key}`));
  return [path];
}

describe('messages and settings', () => {
  it('has the same keys in English and Korean and names every sample signal', () => {
    expect(shape(ko)).toEqual(shape(en));
    for (const id of SAMPLE_SIGNALS) {
      expect(en.signalNames[id], id).toBeTruthy();
      expect(ko.signalNames[id], id).toBeTruthy();
    }
  });

  it('picks the language from ?lang=, then the browser', () => {
    expect(detectLocale('?lang=ko', ['en'])).toBe('ko');
    expect(detectLocale('', ['ko-KR'])).toBe('ko');
    expect(detectLocale('', ['fr-FR'])).toBe('en');
  });

  it('reads the API base and keeps third parties out of the CSP', () => {
    expect(readConfig({ NUNCHI_REPORT_API_BASE: ' /api/ ' }).apiBase).toBe('/api');
    expect(readConfig({}).sourceUrl).toBe('https://github.com/nunchi-dev/nunchi');
    const policy = contentSecurityPolicy('https://stats.example/api');
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain("connect-src 'self' https://stats.example;");
    expect(policy).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
  });

  it('keeps the root of the page origin as an API, apart from no API at all', () => {
    expect(readConfig({}).apiBase).toBe('');
    expect(readConfig({ NUNCHI_REPORT_API_BASE: ' / ' }).apiBase).toBe('/');
    expect(contentSecurityPolicy('/')).toBe(contentSecurityPolicy(''));
  });

  it('allows the API host of every base that fetch would send elsewhere', () => {
    // Without a scheme the host takes the page's: an HTTPS page fetches over HTTPS only.
    expect(contentSecurityPolicy('//stats.example/api')).toContain(
      "connect-src 'self' stats.example;",
    );
    expect(contentSecurityPolicy('/\\stats.example:8443/api')).toContain(
      "connect-src 'self' stats.example:8443;",
    );
    expect(contentSecurityPolicy('HTTPS://Stats.Example/api')).toContain(
      "connect-src 'self' https://stats.example;",
    );
  });

  it.each(['ftp://stats.example/api', 'javascript:alert(1)', 'data:text/plain,x'])(
    'refuses %s, which the policy cannot name',
    (value) => {
      expect(() => readConfig({ NUNCHI_REPORT_API_BASE: value })).toThrow(/NUNCHI_REPORT_API_BASE/);
    },
  );
});

describe('third-party resources', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const ALLOWED = new Set([
    'https://github.com/nunchi-dev/nunchi',
    'https://stats.example/api',
    // The placeholder page origin that API bases are resolved against; .invalid never resolves.
    'https://page.invalid/',
  ]);

  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.(ts|css|html)$/.test(name) ? [path] : [];
    });
  }

  it('appear in the source only as allow-listed links', () => {
    const found: string[] = [];
    for (const file of [join(root, 'index.html'), ...files(join(root, 'src'))])
      for (const [url] of readFileSync(file, 'utf8').matchAll(/https?:\/\/[^\s'"`)<>]+/g))
        if (!ALLOWED.has(url)) found.push(`${relative(root, file)}: ${url}`);
    expect(found).toEqual([]);
  });
});
