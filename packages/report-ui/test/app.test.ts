// @vitest-environment jsdom
import axe from 'axe-core';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSource, type Dashboard, startDashboard, TOKEN_KEY } from '../src/app.js';
import { readConfig } from '../src/config.js';
import type { Anomaly, AnomalyQuery, CohortStats, ReportStats } from '../src/data/model.js';
import {
  LiveStatsSource,
  SampleStatsSource,
  SnapshotStatsSource,
  type StatsDataSource,
  StatsSourceError,
} from '../src/data/source.js';
import { i18n } from '../src/i18n/index.js';
import { overviewSection, signalsSection } from '../src/ui/views.js';

let dashboard: Dashboard | undefined;
let shared: SampleStatsSource;
let sample: ReportStats;

beforeAll(async () => {
  // Computing the synthetic cohorts takes a moment; share one source between the tests.
  shared = new SampleStatsSource({ seed: 1 });
  sample = await shared.loadStats();
});

afterEach(() => {
  dashboard?.destroy();
  dashboard = undefined;
  document.body.innerHTML = '';
});

async function mount(
  search = '?lang=en',
  source?: StatsDataSource,
  pathname = '/',
  storage?: Map<string, string>,
) {
  document.body.innerHTML = '<div id="app"></div>';
  const urls: string[] = [];
  dashboard = startDashboard(document.getElementById('app') as HTMLElement, readConfig({}), {
    location: { search, pathname },
    languages: ['en-US'],
    history: { replaceState: (_s, _t, url) => urls.push(String(url)) },
    createSource: () => source ?? shared,
    ...(storage
      ? {
          storage: {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => void storage.set(key, value),
            removeItem: (key: string) => void storage.delete(key),
          },
        }
      : {}),
  });
  await dashboard.ready;
  return urls;
}

/** A live-like source: these statistics, and anomalies filtered and paged like the API. */
function stubSource(
  stats: ReportStats | Error,
  anomalies: readonly Anomaly[],
  queries: AnomalyQuery[] = [],
): StatsDataSource {
  return {
    kind: 'live',
    loadStats: async () => {
      if (stats instanceof Error) throw stats;
      return stats;
    },
    loadAnomalies: async (query) => {
      queries.push(query);
      const items = anomalies.filter((a) => !query.os || a.os === query.os);
      return { items, next: null };
    },
  };
}

const anomaly = (os: Anomaly['os'], sessionId: string): Anomaly => ({
  sessionId,
  observedAt: '2026-12-01T10:00:00.000Z',
  os,
  browser: 'Chrome 147',
  kind: 'bot',
  ruleId: 'automation-traces',
  finding: 'automation-detected',
  severity: 'high',
  signals: ['env.navigator'],
  params: { indicators: ['webdriver', 'headless-user-agent'], ttl: 52, httpIp: '198.51.100.0/24' },
  summary: 'navigator.webdriver, automation bindings or tampered getters.',
});

const text = (selector: string) => document.querySelector(selector)?.textContent ?? '';
const change = (id: string, value: string) => {
  const select = document.getElementById(id) as HTMLSelectElement;
  select.value = value;
  select.dispatchEvent(new Event('change'));
};
const column = (n: number) =>
  [...document.querySelectorAll(`table.anomalies tbody tr td:nth-child(${n})`)].map(
    (td) => td.textContent,
  );

describe('research dashboard', () => {
  it('renders every panel for the default cohort', async () => {
    await mount();
    for (const id of ['overview', 'signals', 'distribution', 'rules', 'anomalies'])
      expect(document.getElementById(id), id).not.toBeNull();
    expect(text('h1')).toBe('Research dashboard');
    expect(text('.sample-banner')).toContain('Sample data.');
    expect(text('#tile-browsers-label + .tile-value')).toBe('6,000');
    expect(document.querySelectorAll('#signals .bars')).toHaveLength(2);
    expect(document.querySelectorAll('table.anomalies tbody tr')).toHaveLength(20);
  });

  it('passes the axe rules that do not need layout', async () => {
    await mount();
    document.querySelectorAll('details').forEach((d) => {
      d.open = true;
    });
    const results = await axe.run(document, {
      runOnly: {
        type: 'tag',
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
      },
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(
      results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`),
    ).toEqual([]);
  });

  it('switches the cohort of the cohort panels', async () => {
    const urls = await mount();
    change('filter-os', 'linux');
    expect(urls).toContain('?lang=en&os=linux');
    expect(text('#tile-browsers-label + .tile-value')).toBe('800');
    expect(text('#distribution figcaption')).toContain('Linux');
  });

  it('keeps the table view open while anomalies reload', async () => {
    await mount();
    const details = document.querySelector('#signals details') as HTMLDetailsElement;
    details.open = true;
    change('anomaly-severity', 'high');
    await vi.waitFor(() =>
      expect(
        [...document.querySelectorAll('table.anomalies .badge')].every((b) =>
          b.textContent?.includes('High'),
        ),
      ).toBe(true),
    );
    expect((document.querySelector('#signals details') as HTMLDetailsElement).open).toBe(true);
  });

  it('loads more anomalies on request', async () => {
    await mount();
    const first = await shared.loadAnomalies({});
    const second = await shared.loadAnomalies({ cursor: first.next ?? '' });
    const expected = first.items.length + second.items.length;
    (document.getElementById('anomalies-more') as HTMLButtonElement).click();
    await vi.waitFor(() =>
      expect(document.querySelectorAll('table.anomalies tbody tr')).toHaveLength(expected),
    );
    expect(text('#anomalies .more [role="status"]')).toBe(`${expected} shown`);
  });

  it('switches the language without reloading', async () => {
    const urls = await mount('?lang=en');
    (document.querySelector('a[hreflang="ko"]') as HTMLAnchorElement).click();
    expect(document.documentElement.lang).toBe('ko');
    expect(text('h1')).toBe('연구 대시보드');
    expect(urls).toEqual(['?lang=ko']);
  });

  it('shows the distribution of the chosen signal with folded rare values', async () => {
    await mount();
    change('distribution-signal', 'net.http2.frames');
    expect(text('#distribution figcaption')).toContain('HTTP/2');
    const h2 = sample.signals.find((s) => s.signal === 'net.http2.frames')?.byOs[0];
    expect(document.querySelectorAll('#distribution li')).toHaveLength(
      (h2?.topValues.length ?? 0) + ((h2?.otherCount ?? 0) > 0 ? 1 : 0),
    );
  });
});

describe('the anomaly list', () => {
  it('does not depend on a cohort row: it lists every operating system by default', async () => {
    const queries: AnomalyQuery[] = [];
    const stats = { ...sample, cohorts: sample.cohorts.filter((c) => c.os !== 'other') };
    // `other` has too few browsers for a cohort row, but its hits are still anomalies.
    await mount('?lang=en&os=other', stubSource(stats, [anomaly('other', 's_aa')], queries));
    expect(queries[0]).toEqual({});
    expect(column(3)).toEqual(['Other']);
    change('anomaly-os', 'other');
    await vi.waitFor(() => expect(queries.at(-1)).toEqual({ os: 'other' }));
    expect(column(3)).toEqual(['Other']);
  });

  it('says why there are no cohort figures, and still lists the anomalies', async () => {
    const stats = { ...sample, cohorts: [] };
    await mount('?lang=en', stubSource(stats, [anomaly('windows', 's_aa')]));
    expect(text('#overview .note')).toBe(
      'No operating system has 10 or more browsers in this window yet, so there are no cohort figures to show. The anomaly list below does not depend on them.',
    );
    expect(document.getElementById('signals')).toBeNull();
    expect((document.getElementById('filter-os') as HTMLSelectElement).disabled).toBe(true);
    expect(column(2)).toEqual(['s_aa']);
  });

  it('lists the anomalies even when the statistics cannot be loaded', async () => {
    const error = new StatsSourceError('Server answered 503.', 503);
    await mount('?lang=en', stubSource(error, [anomaly('linux', 's_bb')]));
    expect(text('[role="alert"]')).toContain('The statistics could not be loaded');
    expect(column(2)).toEqual(['s_bb']);
  });

  it('says the anomaly list failed, apart from the statistics', async () => {
    const source: StatsDataSource = {
      kind: 'live',
      loadStats: async () => sample,
      loadAnomalies: async () => {
        throw new StatsSourceError('Server answered 503.', 503);
      },
    };
    await mount('?lang=en', source);
    expect(text('#anomalies [role="alert"]')).toBe(
      'The anomaly list could not be loaded. Reload the page to try again.',
    );
    // The statistics loaded: nothing on the page says they did not.
    expect(document.body.textContent).not.toContain('The statistics could not be loaded');
    expect(document.getElementById('overview')).not.toBeNull();
    dashboard?.destroy();
    await mount('?lang=ko', source);
    expect(text('#anomalies [role="alert"]')).toBe(
      '이상 판정 목록을 불러오지 못했습니다. 페이지를 새로 고쳐 다시 시도해 주세요.',
    );
  });

  it('shows a 404 without the no-stats code as a failure, not as an empty state', async () => {
    // A path or proxy that does not reach the API answers a plain 404.
    const missing = new StatsSourceError('Server answered 404.', 404);
    await mount('?lang=en', stubSource(missing, [anomaly('linux', 's_dd')]));
    expect(text('[role="alert"]')).toContain('The statistics could not be loaded');
    expect(text('#overview .note')).not.toContain('No statistics have been computed yet');
  });

  it('shows an empty state, not an error, before any statistics are computed', async () => {
    // The API answers 404 no-stats until the analysis worker's first upload.
    const none = new StatsSourceError('Server answered 404.', 404, 'no-stats');
    await mount('?lang=en', stubSource(none, [anomaly('linux', 's_cc')]));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(text('#overview .note')).toBe(
      'No statistics have been computed yet. They appear once the analysis has run for the first time; the anomaly list below does not depend on them.',
    );
    expect(text('.loading')).toBe('');
    expect(column(2)).toEqual(['s_cc']);
  });

  it('asks for a token when the server wants one, and keeps it for the tab', async () => {
    const tokens: (string | null)[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).authorization ?? null;
      tokens.push(auth);
      if (auth !== 'Bearer right') return new Response('{}', { status: 401 });
      return new Response(JSON.stringify(sample), { status: 200 });
    }) as unknown as typeof fetch;
    const stored = new Map<string, string>();
    const live = new LiveStatsSource(
      'https://stats.example',
      fetchImpl,
      'https://dash.example/report/',
    );
    await mount('?lang=en', live, '/', stored);
    expect(text('.token-form [role="alert"]')).toBe(
      'This server asks for a token before it shares its statistics.',
    );
    const submit = (value: string) => {
      const input = document.getElementById('api-token') as HTMLInputElement;
      expect(input.type).toBe('password');
      input.value = value;
      (input.form as HTMLFormElement).requestSubmit();
    };
    submit('wrong');
    await vi.waitFor(() =>
      expect(text('.token-form [role="alert"]')).toBe('The server did not accept that token.'),
    );
    submit(' right ');
    await vi.waitFor(() => expect(document.querySelector('#tile-pair-label')).not.toBeNull());
    expect(document.querySelector('.token-form')).toBeNull();
    expect(stored.get(TOKEN_KEY)).toBe('right');
    expect(tokens).toEqual([null, 'Bearer wrong', 'Bearer right']);
    // A token the server refuses later is dropped, so that a reload does not send it again.
    dashboard?.destroy();
    tokens.length = 0;
    stored.set(TOKEN_KEY, 'stale');
    const stale = new LiveStatsSource('https://stats.example', fetchImpl, 'https://dash.example/');
    await mount('?lang=en', stale, '/', stored);
    expect(tokens).toEqual(['Bearer stale']);
    expect(text('.token-form [role="alert"]')).toBe('The server did not accept that token.');
    expect(stored.has(TOKEN_KEY)).toBe(false);
    expect(stale.hasToken).toBe(false);
    stored.set(TOKEN_KEY, 'right');
    // The next load in the same tab starts with the kept token.
    dashboard?.destroy();
    tokens.length = 0;
    const again = new LiveStatsSource('https://stats.example', fetchImpl, 'https://dash.example/');
    await mount('?lang=en', again, '/', stored);
    expect(tokens).toEqual(['Bearer right']);
  });

  it('says that another origin lists no anomalies, without asking for them', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(sample), { status: 200 });
    }) as unknown as typeof fetch;
    const live = new LiveStatsSource('https://stats.example', fetchImpl, 'https://dash.example/');
    await mount('?lang=en', live);
    expect(urls).toEqual(['https://stats.example/v1/stats']);
    expect(text('#anomalies .note')).toContain('shares only its statistics with pages on other');
    expect(document.getElementById('anomaly-os')).toBeNull();
    expect(document.querySelector('#anomalies [role="alert"]')).toBeNull();
  });

  it('says which token the dev relay lacks instead of asking for a reload', async () => {
    const refused = new StatsSourceError('Server answered 502.', 502, 'relay-unauthorized');
    const source: StatsDataSource = {
      kind: 'live',
      loadStats: async () => sample,
      loadAnomalies: async () => {
        throw refused;
      },
    };
    await mount('?lang=en', source);
    expect(text('#anomalies [role="alert"]')).toContain('Set NUNCHI_ADMIN_TOKEN');
    expect(text('#anomalies [role="alert"]')).not.toContain('Reload');
    expect(document.getElementById('anomaly-os')).toBeNull();
    dashboard?.destroy();
    await mount('?lang=en', stubSource(refused, []));
    expect(text('[role="alert"]')).toContain('Set NUNCHI_STATS_TOKEN or NUNCHI_ADMIN_TOKEN');
    expect(document.querySelector('.token-form')).toBeNull();
  });

  it('tries failed statistics again when the anomaly list reloads', async () => {
    let fail = true;
    const source: StatsDataSource = {
      ...stubSource(sample, [anomaly('linux', 's_rt')]),
      loadStats: async () => {
        if (fail) throw new StatsSourceError('Server answered 502.', 502);
        return sample;
      },
    };
    await mount('?lang=en&os=linux', source);
    expect(text('[role="alert"]')).toContain('The statistics could not be loaded');
    fail = false;
    change('anomaly-severity', 'high');
    await vi.waitFor(() => expect(document.querySelector('#tile-pair-label')).not.toBeNull());
    expect(document.querySelector('#overview [role="alert"]')).toBeNull();
  });

  it('shows the session and the rule parameters of each hit, as text', async () => {
    const hit = {
      ...anomaly('linux', 's_0123456789abcdef'),
      params: { renderer: '<img src=x onerror=alert(1)>', backend: null, ttl: 52 },
    };
    await mount('?lang=en', stubSource(sample, [hit]));
    const headers = [...document.querySelectorAll('table.anomalies thead th')].map(
      (th) => th.textContent,
    );
    expect(headers.slice(0, 3)).toEqual(['Observed', 'Session', 'Operating system']);
    expect(column(2)).toEqual(['s_0123456789abcdef']);
    const params = [...document.querySelectorAll('table.anomalies .params div')].map(
      (row) => `${row.querySelector('dt')?.textContent}=${row.querySelector('dd')?.textContent}`,
    );
    expect(params).toEqual(['renderer=<img src=x onerror=alert(1)>', 'backend=null', 'ttl=52']);
    expect(document.querySelector('table.anomalies img')).toBeNull();
  });

  it('keeps focus on "Show more", and on the list once the last page is in', async () => {
    await mount();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    const more = () => document.getElementById('anomalies-more') as HTMLButtonElement;
    more().focus();
    more().click();
    await vi.waitFor(() => expect(more().disabled).toBe(false));
    expect(document.activeElement?.id).toBe('anomalies-more');
    while (document.getElementById('anomalies-more')) {
      more().click();
      await vi.waitFor(() =>
        expect(document.querySelector('table.anomalies')?.getAttribute('aria-busy')).toBeNull(),
      );
    }
    expect(document.activeElement?.id).toBe('anomalies-table');
    // The list takes focus where it is: the page does not scroll to it.
    const table = document.getElementById('anomalies-table');
    expect(focus.mock.contexts.filter((element) => element === table).length).toBe(1);
    expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: true }]);
    focus.mockRestore();
  });

  it('moves no focus when "Show more" did not have it', async () => {
    await mount();
    const more = () => document.getElementById('anomalies-more') as HTMLButtonElement;
    // A mouse click in Safari, a tap, or assistive technology: the button is clicked unfocused.
    while (document.getElementById('anomalies-more')) {
      expect(document.activeElement).toBe(document.body);
      more().click();
      await vi.waitFor(() =>
        expect(document.querySelector('table.anomalies')?.getAttribute('aria-busy')).toBeNull(),
      );
      expect(document.activeElement).toBe(document.body);
    }
    expect(document.querySelectorAll('table.anomalies tbody tr').length).toBeGreaterThan(40);
  });
});

describe('the page around the panels', () => {
  it('names the registry version of the loaded statistics in the footer', async () => {
    await mount('?lang=en', stubSource({ ...sample, registryVersion: '9.9.9' }, []));
    expect(text('.site-footer')).toContain('Signal registry 9.9.9');
  });

  it('keeps its links on its own origin when the path starts with two slashes', async () => {
    const urls = await mount('?lang=en', undefined, '//evil.example/');
    const page = 'https://dash.example//evil.example/?lang=en';
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a[hreflang]')];
    for (const link of links)
      expect(new URL(link.getAttribute('href') ?? '', page).origin).toBe('https://dash.example');
    change('filter-os', 'linux');
    expect(dashboard?.state().os).toBe('linux');
    expect(urls.map((url) => new URL(url, page).href)).toEqual([
      'https://dash.example//evil.example/?lang=en&os=linux',
    ]);
  });

  it('uses the API at the root of the page origin, not the sample data', () => {
    expect(createSource(readConfig({ NUNCHI_REPORT_API_BASE: '/' })).kind).toBe('live');
    expect(createSource(readConfig({})).kind).toBe('sample');
  });

  it('reads a snapshot when one is configured, and says when it was taken', async () => {
    expect(createSource(readConfig({ NUNCHI_REPORT_SNAPSHOT_URL: 'snapshot.json' })).kind).toBe(
      'snapshot',
    );
    const body = {
      snapshotVersion: 1,
      takenAt: '2026-12-18T01:02:03.000Z',
      stats: sample,
      anomalies: { items: [anomaly('linux', 's_snap')], truncated: true },
    };
    const source = new SnapshotStatsSource(
      'snapshot.json',
      (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch,
    );
    await mount('?lang=en&os=linux', source);
    expect(text('.sample-banner')).toMatch(
      /^Snapshot of a server's statistics taken .*12\/18\/26.* \(UTC\)\. .* The snapshot holds only the newest 1 anomalies\.$/,
    );
    expect(column(2)).toEqual(['s_snap']);
    expect(text('.sample-banner')).toContain(
      'Sessions whose visitors withdrew or deleted them after it was taken are still in its anomaly list.',
    );
  });

  it('says that a snapshot without statistics was taken before there were any', async () => {
    const body = {
      snapshotVersion: 1,
      takenAt: '2026-12-18T01:02:03.000Z',
      stats: null,
      anomalies: null,
    };
    const source = new SnapshotStatsSource(
      'snapshot.json',
      (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch,
    );
    await mount('?lang=en', source);
    expect(text('#overview .note')).toBe(
      'There were no statistics on the server when this snapshot was taken. The anomaly list below does not depend on them.',
    );
    expect(text('.sample-banner')).toContain('The snapshot leaves out the anomaly list.');
    expect(text('.sample-banner')).not.toContain('withdrew');
  });
});

describe('Simpson index of 0 and small denominators', () => {
  const cohort: CohortStats = {
    os: 'linux',
    sampleSize: 12,
    shareUnique: 1,
    simpson: 0,
    entropyBits: 3.6,
  };

  it('says no pair matched instead of "1 in ∞"', () => {
    const section = overviewSection(i18n('en'), sample, cohort);
    expect(section.querySelector('#tile-pair-label + .tile-value')?.textContent).toBe(
      'No match among 66 pairs',
    );
    const ko = overviewSection(i18n('ko'), sample, cohort);
    expect(ko.querySelector('#tile-pair-label + .tile-value')?.textContent).toBe(
      '66쌍 중 같은 쌍 없음',
    );
  });

  it('draws a signal without any match as the most identifying, and keeps decimals', () => {
    const base = sample.signals[0]?.byOs.find((b) => b.os === 'windows');
    if (!base) throw new Error('the sample has no Windows row');
    const row = (signal: string, simpson: number) => ({
      signal,
      byOs: [{ ...base, sampleSize: 400, simpson, smr: null }],
    });
    const stats = {
      ...sample,
      signals: [
        row('render.fonts', 0),
        row('env.screen', 1),
        row('env.storage', 0.8116),
        row('render.canvas2d', 0.0001),
      ],
    } as ReportStats;
    const section = signalsSection(i18n('en'), stats, 'windows');
    const simpsonBars = section.querySelectorAll('.small-multiples .bars')[1];
    const bars = [...(simpsonBars?.querySelectorAll('li') ?? [])].map((li) => ({
      value: li.querySelector('.bar-value')?.textContent,
      width: (li.querySelector('.bar-track') as HTMLElement).style.getPropertyValue('--value'),
    }));
    expect(bars).toEqual([
      { value: 'No match among 79,800 pairs', width: '100%' },
      { value: '1 in 1 pairs', width: '0%' },
      { value: '1 in 1.23 pairs', width: expect.stringMatching(/^1\.\d+%$/) },
      { value: '1 in 10,000 pairs', width: expect.stringMatching(/^8\d\.\d+%$/) },
    ]);
  });
});
