// @vitest-environment jsdom
import axe from 'axe-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type App, startApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import { SampleDataSource } from '../src/data/sample-source.js';
import { DataSourceError, type DemoDataSource } from '../src/data/source.js';
import { i18n } from '../src/i18n/index.js';
import { generateReport } from '../src/mock/generate.js';
import { networkSection } from '../src/ui/network.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const ZERO = { network: 0, browser: 0, verdicts: 0, uniqueness: 0, adapters: 0 };
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0';

let app: App | undefined;

afterEach(() => {
  app?.destroy();
  app = undefined;
  Reflect.deleteProperty(globalThis, 'AudioContext');
  document.body.innerHTML = '';
});

async function mount(
  search = '',
  languages: readonly string[] = ['en-US'],
  source?: () => DemoDataSource,
) {
  document.body.innerHTML = '<div id="app"></div>';
  const root = document.getElementById('app') as HTMLElement;
  const urls: string[] = [];
  app = startApp(root, readConfig({}), {
    location: { origin: 'https://demo.example', pathname: '/', search, host: 'demo.example' },
    languages,
    userAgent: FIREFOX,
    history: { replaceState: (_state, _title, url) => urls.push(String(url)) },
    createSource: (_config, persona) =>
      source?.() ?? new SampleDataSource({ persona, seed: 1, delays: ZERO, now: () => NOW }),
  });
  await app.ready;
  return { root, urls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const text = (selector: string) => document.querySelector(selector)?.textContent ?? '';

describe('demo page', () => {
  it('renders every layer once the report is complete', async () => {
    await mount();
    for (const id of [
      'network',
      'browser',
      'verdicts',
      'uniqueness',
      'adapters',
      'revisit',
      'research',
    ])
      expect(byId(id), id).not.toBeNull();
    expect(document.querySelectorAll('[aria-busy="true"]')).toHaveLength(0);
    expect(text('.status-line')).toBe('All results are in.');
    expect(text('.hero-figure')).toBe('1 in 48,211');
    expect(text('.sample-banner')).toContain('Sample data.');
    expect(document.querySelectorAll('h1')).toHaveLength(1);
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
      // jsdom has no layout or computed colours; contrast is checked in a real browser.
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(
      results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`),
    ).toEqual([]);
  });

  it('follows the browser language and switches without reloading', async () => {
    const { urls } = await mount('', ['ko-KR', 'ko']);
    expect(document.documentElement.lang).toBe('ko');
    expect(document.title).toBe('사이트가 보는 나 — Nunchi');
    const english = document.querySelector<HTMLAnchorElement>('a[hreflang="en"]');
    expect(english?.getAttribute('href')).toBe('/?lang=en');
    english?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(document.documentElement.lang).toBe('en');
    expect(text('h1')).toBe('What sites see when you visit');
    expect(urls).toEqual(['/?lang=en']);
  });

  it('keeps a visit for at most an hour, says so, and deletes on request', async () => {
    await mount();
    expect(text('.trust-status')).toContain(
      'To show you these results, the server keeps them for at most one hour',
    );
    expect(text('.trust-sample')).toContain('nothing leaves your browser');
    byId<HTMLInputElement>('trust-contribute').click();
    await settle();
    expect(text('.trust-status')).toContain(
      'You contribute these results to the research dataset until',
    );
    byId('trust-delete').click();
    expect(text('#trust-delete-question')).toContain('Delete everything');
    byId('trust-delete-confirm').click();
    await settle();
    expect(text('.trust .status')).toBe(
      'Deleted. Nothing about this visit or your earlier contributions is kept on the server.',
    );
    expect(text('.trust-status')).toBe('Nothing about this visit is kept on the server.');
    expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(false);
  });

  it('starts a re-visit test with a link that carries only a test id', async () => {
    await mount('?lang=en');
    byId('revisit-start').click();
    await settle();
    const link = byId<HTMLInputElement>('revisit-link').value;
    expect(link).toMatch(/^https:\/\/demo\.example\/\?revisit=rt_[a-z0-9]+&lang=en$/);
    const status = [...document.querySelectorAll('.trust-status')].map((p) => p.textContent);
    expect(status.join(' ')).toContain('kept until');
  });

  it('shows the comparison first when opened from a test link', async () => {
    await mount('?revisit=rt_abcdefgh');
    const result = byId('revisit-result');
    expect(
      result.compareDocumentPosition(byId('network')) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(result.textContent).toContain('Recognised: same visitor');
    expect(result.textContent).toContain('Your browser fingerprint is the same in both visits');
    expect(result.textContent).toContain('Device fingerprint');
    expect(result.querySelector('.score-meter')).toBeNull();
  });

  it('keeps research mode behind an explicit opt-in', async () => {
    class AudioContext {
      createScriptProcessor() {}
    }
    Object.assign(globalThis, { AudioContext });
    await mount();
    const run = byId<HTMLButtonElement>('research-run');
    expect(run.disabled).toBe(true);
    expect(text('#research-hint')).toBe('Tick the box above to enable research mode.');
    byId<HTMLInputElement>('research-consent').click();
    expect(byId<HTMLButtonElement>('research-run').disabled).toBe(false);
    expect(text('#research .note-strong')).toContain('You are using Firefox');
  });

  it('explains when Web Audio is missing instead of offering the replica', async () => {
    await mount();
    expect(byId('research-run')).toBeNull();
    expect(text('#research .missing')).toContain('does not support');
  });

  it('switches the sample browser', async () => {
    const { urls } = await mount();
    const select = byId<HTMLSelectElement>('sample-persona');
    select.value = 'headless-bot';
    select.dispatchEvent(new Event('change'));
    expect(urls).toContain('/?persona=headless-bot');
    await vi.waitFor(() =>
      expect(text('#verdicts .verdict-detected .card-title')).toBe('Bot or automation'),
    );
    expect(text('.sample-banner')).toContain('Headless Chrome on a server');
  });

  it('opens external links without an opener or referrer', async () => {
    await mount();
    const external = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="http"]')];
    expect(external.length).toBeGreaterThan(0);
    for (const link of external) expect(link.rel).toBe('noopener noreferrer');
  });
});

describe('network section', () => {
  it('credits the IP data sources the server names, and nothing otherwise', () => {
    const attribution = [
      { text: 'IP Geolocation by DB-IP', url: 'https://db-ip.com', license: 'CC-BY-4.0' },
    ];
    const credited = networkSection(
      i18n('en'),
      generateReport('windows-chrome', { ipAttribution: attribution }).network,
    );
    expect(credited.querySelector('.ip-credits')?.textContent).toBe(
      'IP data: IP Geolocation by DB-IP (CC-BY-4.0)',
    );
    expect(credited.querySelector<HTMLAnchorElement>('.ip-credits a')?.href).toBe(
      'https://db-ip.com/',
    );
    const plain = networkSection(i18n('en'), generateReport('windows-chrome').network);
    expect(plain.querySelector('.ip-credits')).toBeNull();
  });
});

describe('a returning contributor', () => {
  const earlier = { sessions: 2, retainUntil: '2026-12-20T08:00:00.000Z' };
  const returning = () =>
    new SampleDataSource({
      persona: 'windows-chrome',
      seed: 1,
      delays: ZERO,
      now: () => NOW,
      earlierContributions: earlier,
    });
  const status = () => [...document.querySelectorAll('.trust-status')].map((p) => p.textContent);

  it('sees the earlier contributions and can withdraw them without contributing again', async () => {
    await mount('', ['en-US'], returning);
    expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(false);
    expect(status().join(' ')).toContain(
      'Results you contributed on 2 earlier visits are in the research dataset until Dec 20, 2026.',
    );
    byId('trust-withdraw').click();
    await settle();
    expect(text('.trust .status')).toContain('Withdrawn.');
    expect(status().join(' ')).not.toContain('earlier visits');
    expect(document.getElementById('trust-withdraw')).toBeNull();
  });

  it('withdraws the earlier contributions when the box is unticked', async () => {
    await mount('', ['en-US'], returning);
    byId<HTMLInputElement>('trust-contribute').click();
    await settle();
    expect(status().join(' ')).toContain('You contribute these results');
    expect(status().join(' ')).toContain('2 earlier visits');
    byId<HTMLInputElement>('trust-contribute').click();
    await settle();
    expect(text('.trust .status')).toContain('earlier visits included');
    expect(status().join(' ')).not.toContain('earlier visits');
  });

  it('deletes the earlier contributions with everything else', async () => {
    await mount('', ['ko'], returning);
    expect(status().join(' ')).toContain('이전 방문 2회에서 기여한 결과');
    byId('trust-delete').click();
    expect(text('#trust-delete-question')).toContain('이전 방문에서 기여한 결과');
    byId('trust-delete-confirm').click();
    await settle();
    expect(status()).toEqual(['이 방문에 대해 서버에 남아 있는 정보가 없습니다.']);
    expect(document.getElementById('trust-withdraw')).toBeNull();
  });

  it('has no accessibility violations with the withdraw button shown', async () => {
    const { root } = await mount('', ['en-US'], returning);
    const results = await axe.run(root, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('a report the server has not finished', () => {
  it('says which parts did not arrive instead of loading forever', async () => {
    // Like the live server today: no verdicts yet, and only network fingerprints.
    const full = generateReport('windows-chrome');
    const partial = {
      ...generateReport('windows-chrome', {
        layers: ['network', 'browser', 'uniqueness', 'adapters'],
      }),
      adapters: (full.adapters ?? []).filter((a) => a.layer === 'network'),
    };
    const sample = new SampleDataSource({ persona: 'windows-chrome', seed: 1, now: () => NOW });
    const live: DemoDataSource = {
      kind: 'live',
      loadReport: async (onUpdate) => {
        onUpdate(partial);
        return partial;
      },
      setContribution: (contribute) => sample.setContribution(contribute),
      deleteResults: () => sample.deleteResults(),
      startRevisitTest: () => sample.startRevisitTest(),
      checkRevisit: (testId) => sample.checkRevisit(testId),
      rawPayload: () => null,
    };
    await mount('', ['en-US'], () => live);
    await settle();
    expect(text('.intro')).toContain('Some results did not arrive: Verdicts.');
    expect(byId('verdicts').getAttribute('aria-busy')).toBeNull();
    expect(text('#verdicts .not-ready')).toContain('the server has not produced this part');
    expect(document.querySelectorAll('#adapters li.adapter')).toHaveLength(8);
    expect(document.querySelector('.loading')).toBeNull();
  });

  it('says a re-visit test needs the fingerprint first when the server is not ready', async () => {
    const sample = new SampleDataSource({ persona: 'windows-chrome', seed: 1, now: () => NOW });
    const live: DemoDataSource = {
      kind: 'live',
      loadReport: (onUpdate, signal) => sample.loadReport(onUpdate, signal),
      setContribution: (contribute) => sample.setContribution(contribute),
      deleteResults: () => sample.deleteResults(),
      startRevisitTest: async () => {
        throw new DataSourceError('Not ready.', 'not-ready');
      },
      checkRevisit: async () => {
        throw new DataSourceError('Not ready.', 'not-ready');
      },
      rawPayload: () => null,
    };
    await mount('?revisit=rt_abcdefgh', ['en-US'], () => live);
    expect(text('#revisit-result [role="alert"]')).toContain(
      "This visit's fingerprint is not ready",
    );
    byId('revisit-start').click();
    await settle();
    expect(text('#revisit [role="alert"]')).toContain('Your fingerprint is not ready yet');
  });
});
