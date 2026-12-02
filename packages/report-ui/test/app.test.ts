// @vitest-environment jsdom
import axe from 'axe-core';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Dashboard, startDashboard } from '../src/app.js';
import { readConfig } from '../src/config.js';
import type { ReportStats } from '../src/data/model.js';
import { SampleStatsSource } from '../src/data/source.js';

let dashboard: Dashboard | undefined;
let shared: SampleStatsSource;

beforeAll(async () => {
  // Computing the synthetic cohorts takes a moment; share one source between the tests.
  shared = new SampleStatsSource({ seed: 1 });
  await shared.loadStats();
});

afterEach(() => {
  dashboard?.destroy();
  dashboard = undefined;
  document.body.innerHTML = '';
});

async function mount(search = '?lang=en') {
  document.body.innerHTML = '<div id="app"></div>';
  const urls: string[] = [];
  dashboard = startDashboard(document.getElementById('app') as HTMLElement, readConfig({}), {
    location: { search, pathname: '/' },
    languages: ['en-US'],
    history: { replaceState: (_s, _t, url) => urls.push(String(url)) },
    createSource: () => shared,
  });
  await dashboard.ready;
  return urls;
}

const text = (selector: string) => document.querySelector(selector)?.textContent ?? '';
const change = (id: string, value: string) => {
  const select = document.getElementById(id) as HTMLSelectElement;
  select.value = value;
  select.dispatchEvent(new Event('change'));
};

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

  it('switches the cohort for every panel and the anomaly list', async () => {
    const urls = await mount();
    change('filter-os', 'linux');
    expect(urls).toContain('/?lang=en&os=linux');
    expect(text('#tile-browsers-label + .tile-value')).toBe('800');
    expect(text('#distribution figcaption')).toContain('Linux');
    await vi.waitFor(() => {
      const rows = [...document.querySelectorAll('table.anomalies tbody tr td:nth-child(2)')];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((td) => td.textContent === 'Linux')).toBe(true);
    });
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
    const first = await shared.loadAnomalies({ os: 'windows' });
    const second = await shared.loadAnomalies({ os: 'windows', cursor: first.next ?? '' });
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
    expect(urls).toEqual(['/?lang=ko']);
  });

  it('shows the distribution of the chosen signal with folded rare values', async () => {
    await mount();
    change('distribution-signal', 'net.http2.frames');
    expect(text('#distribution figcaption')).toContain('HTTP/2');
    const stats = (await shared.loadStats()) as ReportStats;
    const h2 = stats.signals.find((s) => s.signal === 'net.http2.frames')?.byOs[0];
    expect(document.querySelectorAll('#distribution li')).toHaveLength(
      (h2?.topValues.length ?? 0) + ((h2?.otherCount ?? 0) > 0 ? 1 : 0),
    );
  });
});
