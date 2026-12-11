// @vitest-environment jsdom
import axe from 'axe-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type App, createSource, startApp } from '../src/app.js';
import { readConfig } from '../src/config.js';
import type { CollectHook } from '../src/data/collection.js';
import { LiveDataSource } from '../src/data/live-source.js';
import type { StorageState } from '../src/data/model.js';
import { SampleDataSource } from '../src/data/sample-source.js';
import { DataSourceError, type DemoDataSource } from '../src/data/source.js';
import { i18n } from '../src/i18n/index.js';
import { generateReport, generateRevisitResult, NOTHING_STORED } from '../src/mock/generate.js';
import {
  type StorageAction,
  type TrustState,
  trustPanel,
  type VisitEnd,
} from '../src/ui/layout.js';
import { networkSection } from '../src/ui/network.js';
import { agreement, researchResults } from '../src/ui/research.js';
import { revisitResultSection, revisitSection } from '../src/ui/revisit.js';
import { uniquenessSection } from '../src/ui/uniqueness.js';
import { stubLocks } from './locks.js';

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

function start(
  search = '',
  languages: readonly string[] = ['en-US'],
  source?: () => DemoDataSource,
  pathname = '/',
  now: () => Date = () => NOW,
) {
  document.body.innerHTML = '<div id="app"></div>';
  const root = document.getElementById('app') as HTMLElement;
  const urls: string[] = [];
  app = startApp(root, readConfig({}), {
    location: { origin: 'https://demo.example', pathname, search, host: 'demo.example' },
    languages,
    userAgent: FIREFOX,
    history: { replaceState: (_state, _title, url) => urls.push(String(url)) },
    createSource: (_config, persona) =>
      source?.() ?? new SampleDataSource({ persona, seed: 1, delays: ZERO, now: () => NOW }),
    now,
  });
  return { root, urls, app };
}

async function mount(
  search = '',
  languages: readonly string[] = ['en-US'],
  source?: () => DemoDataSource,
  pathname = '/',
  now: () => Date = () => NOW,
) {
  const started = start(search, languages, source, pathname, now);
  await started.app.ready;
  return started;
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
    expect(english?.getAttribute('href')).toBe('?lang=en');
    english?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(document.documentElement.lang).toBe('en');
    expect(text('h1')).toBe('What sites see when you visit');
    expect(urls).toEqual(['?lang=en']);
  });

  it('keeps its own links on its own origin when the path starts with two slashes', async () => {
    const { urls } = await mount('?lang=en', ['en-US'], undefined, '//evil.example/');
    const page = 'https://demo.example//evil.example/?lang=en';
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a[hreflang]')];
    expect(links).toHaveLength(2);
    for (const link of links)
      expect(new URL(link.getAttribute('href') ?? '', page).origin).toBe('https://demo.example');
    links[1]?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
    );
    expect(document.documentElement.lang).toBe('ko');
    expect(urls.map((url) => new URL(url, page).href)).toEqual([
      'https://demo.example//evil.example/?lang=ko',
    ]);
  });

  it('keeps a visit for at most an hour, says so, and deletes on request', async () => {
    await mount();
    expect(text('.trust-status')).toContain(
      'for at most one hour. The last raw files leave its disk within about 70 minutes after that.',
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
    // The answer proves only what the browser's cookies reached, so the page claims no more.
    expect(text('.trust .status')).toBe(
      "Deleted. What this browser's cookies reached on the server can no longer be read through this page or the API, and the last raw files leave its disk within about 70 minutes. Anything the cookies did not reach, because they had been cleared or were blocked, expires later: a visit when its hour ends, a contribution when its 30 days end.",
    );
    expect(document.querySelectorAll('.trust-status')).toHaveLength(0);
    expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(false);
  });

  it('starts a re-visit test with a link that carries only a test id', async () => {
    await mount('?lang=en');
    byId('revisit-start').click();
    await settle();
    const link = byId<HTMLInputElement>('revisit-link').value;
    // Sample data: the link also names the sample browser, which the second visit shows again.
    expect(link).toMatch(
      /^https:\/\/demo\.example\/\?revisit=rt_[a-z0-9]+&lang=en&persona=windows-chrome$/,
    );
    const status = [...document.querySelectorAll('.trust-status')].map((p) => p.textContent);
    expect(status.join(' ')).toContain('kept until');
  });

  it('opens the second visit of a sample test with the same sample browser', async () => {
    await mount('?persona=ios-safari&lang=en');
    byId('revisit-start').click();
    await settle();
    const link = new URL(byId<HTMLInputElement>('revisit-link').value);
    expect(link.searchParams.get('persona')).toBe('ios-safari');
    app?.destroy();
    // The second visit, opened from the link: Safari on iPhone, whose outcome is a probable link.
    await mount(link.search);
    expect(app?.state().persona).toBe('ios-safari');
    expect(text('#revisit-result .revisit-outcome')).toContain('Probably the same visitor');
  });

  it('gives live links nothing but the test id and the language', async () => {
    const sample = new SampleDataSource({ persona: 'windows-chrome', seed: 1, now: () => NOW });
    const live: DemoDataSource = {
      kind: 'live',
      loadReport: (onUpdate, signal) => sample.loadReport(onUpdate, signal),
      setContribution: (contribute) => sample.setContribution(contribute),
      deleteResults: () => sample.deleteResults(),
      startRevisitTest: () => sample.startRevisitTest(),
      checkRevisit: (testId) => sample.checkRevisit(testId),
    };
    await mount('?persona=ios-safari&lang=ko', ['en-US'], () => live);
    byId('revisit-start').click();
    await settle();
    expect(byId<HTMLInputElement>('revisit-link').value).toMatch(
      /^https:\/\/demo\.example\/\?revisit=rt_[a-z0-9]+&lang=ko$/,
    );
  });

  it('hides the test link without deleting anything on the server', async () => {
    const sample = new SampleDataSource({
      persona: 'windows-chrome',
      seed: 1,
      delays: ZERO,
      now: () => NOW,
    });
    const deleteResults = vi.spyOn(sample, 'deleteResults');
    await mount('', ['en-US'], () => sample);
    byId<HTMLInputElement>('trust-contribute').click();
    await settle();
    byId('revisit-start').click();
    await settle();
    expect(text('#revisit')).toContain('Starting a new test replaces it');
    byId('revisit-hide').focus();
    byId('revisit-hide').click();
    expect(deleteResults).not.toHaveBeenCalled();
    expect(byId('revisit-link')).toBeNull();
    expect(document.activeElement?.id).toBe('revisit-start');
    // The contribution stays, and so does the test until it expires: the panel still says so.
    expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(true);
    const status = [...document.querySelectorAll('.trust-status')].map((p) => p.textContent);
    expect(status.join(' ')).toContain('for the re-visit test');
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
    expect(urls).toContain('?persona=headless-bot');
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

describe('trust panel', () => {
  // Everything a storage state can show at once.
  const storage = {
    stored: true,
    contributing: true,
    retainUntil: '2027-01-01T10:00:00.000Z',
    revisitTest: {
      testId: 'rt_abcdefghijklmnopqrstuv',
      createdAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 900_000).toISOString(),
    },
    earlierContributions: { sessions: 2, retainUntil: '2026-12-20T08:00:00.000Z' },
  };
  const actions = {
    onContribute() {},
    onWithdraw() {},
    onDelete() {},
    onConfirmDelete() {},
    onCancelDelete() {},
  };
  const trust = (state: Partial<TrustState>): TrustState => ({
    storage,
    sample: false,
    confirmDelete: false,
    busy: false,
    message: '',
    failedAction: null,
    ended: null,
    ...state,
  });
  const panel = (state: Partial<TrustState>) =>
    trustPanel(i18n('en'), trust(state), 'https://source.invalid/', actions, NOW);
  const lines = (ended: VisitEnd) =>
    [...panel({ ended }).querySelectorAll('.trust-status')].map((line) => line.textContent);
  const status = (state: Partial<TrustState>) => panel(state).querySelector('.status')?.textContent;

  it('says what the server keeps while the visit is open', () => {
    const open = lines(null);
    expect(open).toHaveLength(3);
    expect(open[0]).toContain('You contribute these results to the research dataset until');
    expect(open[1]).toContain('Your fingerprint is kept until');
    expect(open[2]).toBe(
      'Results you contributed on 2 earlier visits are in the research dataset until Dec 20, 2026.',
    );
  });

  it('says only what the server last said once the visit has ended', () => {
    // Whatever storage state the panel is given: the page cannot know what is still there.
    for (const ended of ['gone', 'unreached'] as const) {
      expect(lines(ended)).toEqual([
        "The server last said that it keeps these results in the research dataset until Jan 1, 2027. That may have changed since. “Withdraw all my contributions” or “Delete my results” removes them if this browser's cookies still reach them.",
        'The server last listed results you contributed on 2 earlier visits, kept in the research dataset until Dec 20, 2026. That may have changed since.',
      ]);
    }
  });

  it('says only that an action which failed was not confirmed, until one is answered', () => {
    const open: Record<StorageAction, string> = {
      'opt-in':
        "This page got no confirmation that your results were contributed. They may have been, and would then be kept for 30 days. Try again, or use “Delete my results” to delete what this browser's cookies reach.",
      'opt-out':
        "This page got no confirmation that your contributions were withdrawn. They may still be in the research dataset. Try again, or use “Delete my results” to delete what this browser's cookies reach.",
      withdraw:
        "This page got no confirmation that your contributions were withdrawn. They may still be in the research dataset. Try again with “Withdraw all my contributions”, or use “Delete my results” to delete what this browser's cookies reach.",
      delete:
        "This page got no confirmation that your results were deleted. The server may still keep them. Try again with “Delete my results” to delete what this browser's cookies reach.",
    };
    const named = open.withdraw;
    const once = {
      ...open,
      'opt-in':
        "This page got no confirmation that your results were contributed. They may have been, and would then be kept for 30 days. Use “Delete my results” to delete what this browser's cookies reach.",
      'opt-out': named,
    };
    const message = 'What the last action said.';
    for (const failedAction of Object.keys(open) as StorageAction[]) {
      for (const ended of [null, 'gone', 'unreached'] as const) {
        const unconfirmed = (ended ? once : open)[failedAction];
        expect(status({ message, failedAction, ended })).toBe(unconfirmed);
        const lines = panel({ failedAction, ended }).querySelectorAll('.trust-status');
        expect(lines).toHaveLength(0);
        // Another action is under way: it has no answer yet.
        expect(status({ failedAction, ended, busy: true })).toBe('');
        expect(status({ message, ended })).toBe(message);
      }
    }
  });

  it('names Withdraw after a failed opt-out only while it is offered', () => {
    const withoutEarlier = { ...storage, earlierContributions: null };
    // Once the visit has ended, Withdraw is there for this visit's contribution too.
    const ended = { storage: withoutEarlier, ended: 'unreached' } as const;
    expect(panel(ended).querySelector('#trust-withdraw')).not.toBeNull();
    expect(status({ ...ended, failedAction: 'opt-out' })).toContain(
      'Withdraw all my contributions',
    );
    // While it is open, the box withdraws this visit's, and Withdraw only the earlier ones.
    const open = { storage: withoutEarlier };
    expect(panel(open).querySelector('#trust-withdraw')).toBeNull();
    expect(status({ ...open, failedAction: 'withdraw' })).toBe(
      "This page got no confirmation that your contributions were withdrawn. They may still be in the research dataset. Use “Delete my results” to delete what this browser's cookies reach.",
    );
  });
});

describe('re-visit sections', () => {
  const en = i18n('en');
  const tr = en.t.revisit;
  const actions = { onStart() {}, onCopy() {}, onHide() {} };
  const note = en.t.trust.endedUnreached;
  const ready = {
    phase: 'ready',
    test: {
      testId: 'rt_abcdefghijklmnopqrstuv',
      createdAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 900_000).toISOString(),
    },
    url: 'https://demo.example/?revisit=rt_abcdefghijklmnopqrstuv&lang=en',
    status: '',
  } as const;
  const failed = { phase: 'error', code: 'failed' } as const;

  it('show the test link and a failure while the visit is open', () => {
    expect(revisitSection(en, ready, actions).querySelector('#revisit-link')).not.toBeNull();
    expect(revisitSection(en, failed, actions).querySelector('[role="alert"]')?.textContent).toBe(
      en.t.trust.failed,
    );
  });

  it('show only the note once the visit has ended, whatever state they are given', () => {
    for (const start of [ready, failed]) {
      const section = revisitSection(en, start, actions, note);
      expect(section.querySelector('#revisit-link')).toBeNull();
      expect(section.querySelector('[role="alert"]')).toBeNull();
      expect(section.querySelector('#revisit-ended')?.textContent).toBe(note);
    }
  });

  it('ask for a new test on the page only while the visit is open', () => {
    const alert = (code: 'expired' | 'not-found', ended: boolean) =>
      revisitResultSection(en, { phase: 'error', code }, ended)?.querySelector('[role="alert"]')
        ?.textContent;
    expect(alert('expired', false)).toBe(tr.expired);
    expect(alert('not-found', false)).toBe(tr.notFound);
    expect(alert('expired', true)).toBe(
      'This test has expired. To start a new one, reload the page.',
    );
    expect(alert('not-found', true)).toBe(
      'This test no longer exists. To start a new one, reload the page.',
    );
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
    expect(text('.trust .status')).toContain(
      '마지막 원본 파일은 약 70분 안에 디스크에서 지워집니다.',
    );
    expect(status()).toEqual([]);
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
    };
    await mount('', ['en-US'], () => live);
    await settle();
    expect(text('.intro')).toContain('Not analysed yet: Verdicts.');
    expect(byId('verdicts').getAttribute('aria-busy')).toBeNull();
    expect(text('#verdicts .not-ready')).toContain('Not analysed yet');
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

describe('data source choice', () => {
  it('uses the API at the root of the page origin, not the sample data', () => {
    const config = (base: string) => readConfig({ NUNCHI_DEMO_API_BASE: base });
    expect(createSource(config('/'), 'windows-chrome').kind).toBe('live');
    expect(createSource(config(''), 'windows-chrome').kind).toBe('sample');
  });
});

describe('live polling', () => {
  it('leaves the page alone while the polls only restamp the report', async () => {
    const sid = 's_0123456789abcdef';
    const layers = ['network', 'browser'] as const;
    const partial = { ...generateReport('windows-chrome', { layers }), sessionId: sid };
    let polls = 0;
    const fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/session'))
        return new Response(JSON.stringify({ sid, nonce: 'n_0123456789' }));
      polls += 1;
      // Like W3's server: the same report, with a new generatedAt on every answer.
      const generatedAt = new Date(NOW.getTime() + polls * 400).toISOString();
      return new Response(JSON.stringify({ ...partial, generatedAt }), {
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch;
    const wakeups: (() => void)[] = [];
    const sleep = (_ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        wakeups.push(resolve);
        signal.addEventListener('abort', () => reject(new DataSourceError('aborted', 'aborted')));
      });
    const collect: CollectHook = async (_session, { onChange }) =>
      onChange({
        phase: 'sent',
        retryAt: null,
        sent: [{ id: 'x', kind: 'payload', json: '{}', bytes: 2, count: 1, answer: 'accepted' }],
      });
    stubLocks();
    start('', ['en-US'], () => new LiveDataSource({ apiBase: '/api', fetch, sleep, collect }));
    // The collection ends at once, and the report is polled once more.
    await vi.waitFor(() => expect(wakeups).toHaveLength(2));
    const details = document.querySelector<HTMLDetailsElement>('#sent details');
    if (details) details.open = true;
    const selectors = [
      '#network',
      '#browser',
      '#sent',
      '#trust-delete',
      '.status-line',
      '.site-footer',
    ];
    const before = selectors.map((selector) => document.querySelector(selector));
    expect(before.every((node) => node !== null)).toBe(true);
    for (let i = 0; i < 3; i++) {
      for (const wake of wakeups.splice(0)) wake();
      await vi.waitFor(() => expect(wakeups).toHaveLength(1));
    }
    expect(polls).toBe(5);
    selectors.forEach((selector, i) => {
      expect(document.querySelector(selector), selector).toBe(before[i]);
    });
    expect(details?.open).toBe(true);
  });
});

describe('deleting while the report is still loading', () => {
  const partial = generateReport('windows-chrome', { layers: ['network'] });
  const complete = generateReport('windows-chrome');

  /** A live-like source whose report stays partial until `finish`, and whose deletion we control. */
  function loading(deleteResults: DemoDataSource['deleteResults']) {
    const sample = new SampleDataSource({ persona: 'windows-chrome', seed: 1, now: () => NOW });
    const control = {
      finish: () => {},
      fail: (_error: unknown) => {},
      source: {
        kind: 'live',
        loadReport: (onUpdate, signal) =>
          new Promise((resolve, reject) => {
            onUpdate(partial);
            control.finish = () => {
              onUpdate(complete);
              resolve(complete);
            };
            control.fail = reject;
            // Like fetch: an abort while the body is read rejects with a DOMException.
            signal.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            );
          }),
        setContribution: (contribute) => sample.setContribution(contribute),
        deleteResults,
        startRevisitTest: () => sample.startRevisitTest(),
        checkRevisit: (testId) => sample.checkRevisit(testId),
      } satisfies DemoDataSource,
    };
    return control;
  }

  const confirmDelete = async () => {
    byId('trust-delete').click();
    byId('trust-delete-confirm').click();
    await settle();
  };

  it('keeps loading the report when the deletion fails', async () => {
    const control = loading(async () => {
      throw new DataSourceError('Server answered 503.', 'server');
    });
    start('', ['en-US'], () => control.source);
    await settle();
    byId('trust-delete').click();
    byId('trust-delete-confirm').focus();
    byId('trust-delete-confirm').click();
    await settle();
    expect(text('.trust .status')).toBe(
      "This page got no confirmation that your results were deleted. The server may still keep them. Try again with “Delete my results” to delete what this browser's cookies reach.",
    );
    // The button that the message names is back, and so is the focus.
    expect(byId('trust-delete-group')).toBeNull();
    expect(document.activeElement?.id).toBe('trust-delete');
    control.finish();
    await settle();
    expect(app?.state().phase).toBe('done');
    expect(text('.status-line')).toBe('All results are in.');
  });

  describe('when a poll learns of the deletion first', () => {
    /** The server deleted the session, and the next poll says so before the deletion's answer. */
    async function learns() {
      const answer = {
        with: (_storage: typeof NOTHING_STORED) => {},
        fail: (_error: unknown) => {},
      };
      const control = loading(
        () =>
          new Promise((resolve, reject) => {
            answer.with = resolve;
            answer.fail = reject;
          }),
      );
      start('', ['en-US'], () => control.source);
      await settle();
      await confirmDelete();
      control.fail(new DataSourceError('Not found.', 'not-found'));
      await settle();
      // It does not say why: the answer does.
      expect(app?.state().trust.ended).toBeNull();
      expect(byId('trust-ended')).toBeNull();
      expect(text('.status-line')).not.toContain('could not be loaded');
      return answer;
    }

    it('reads as a deletion all the same', async () => {
      const answer = await learns();
      answer.with(NOTHING_STORED);
      await settle();
      expect(app?.state().phase).toBe('partial');
      expect(app?.state().trust.ended).toBe('gone');
      expect(text('#trust-ended')).toBe(i18n('en').t.trust.ended);
      expect(text('.trust .status')).toBe(i18n('en').t.trust.deleted);
    });

    it('ends the visit all the same when its answer does not come', async () => {
      const answer = await learns();
      answer.fail(new DataSourceError('Failed to fetch.', 'network'));
      await settle();
      expect(app?.state().phase).toBe('partial');
      expect(app?.state().trust.ended).toBe('unreached');
      expect(text('#trust-ended')).toBe(i18n('en').t.trust.endedUnreached);
      expect(text('.trust .status')).toContain('no confirmation that your results were deleted');
    });
  });

  it('takes no aborted body read for a failure once the deletion went through', async () => {
    const control = loading(async () => NOTHING_STORED);
    start('', ['en-US'], () => control.source);
    await settle();
    await confirmDelete();
    expect(app?.state().phase).toBe('partial');
    expect(text('.status-line')).toBe(
      'Some results did not arrive: Browser, Verdicts, Uniqueness, and Fingerprints.',
    );
    expect(text('.trust .status')).toBe(i18n('en').t.trust.deleted);
  });
});

describe('a 404 before any report', () => {
  // The browser kept no session cookie (blocked cookies, a cross-site API). The session opens and
  // the server keeps it for its hour, but no later request finds it: reports and tests answer 404.
  const noCookie = (async (url: string | URL | Request) =>
    String(url).endsWith('/session')
      ? new Response(null, { status: 204 })
      : new Response('{}', { status: 404 })) as typeof globalThis.fetch;
  const live = (fetch: typeof globalThis.fetch) => () =>
    new LiveDataSource({ apiBase: '/api', fetch });
  const { trust } = i18n('en').t;
  const claimsDeletion = () =>
    [trust.deleted, trust.ended, trust.endedUnreached].some((said) =>
      (document.body.textContent ?? '').includes(said),
    );

  it('is a failure to load, not a deleted visit', async () => {
    await mount('', ['en-US'], live(noCookie));
    expect(app?.state().phase).toBe('error');
    expect(text('.status-line')).toContain('could not be loaded');
    expect(byId('trust-ended')).toBeNull();
    expect(app?.state().trust.ended).toBeNull();
  });

  it('does not say the visit ended when a test cannot start', async () => {
    await mount('', ['en-US'], live(noCookie));
    byId('revisit-start').click();
    await settle();
    expect(text('#revisit [role="alert"]')).toBe('That did not work. Please try again.');
    expect(app?.state().trust.ended).toBeNull();
    expect(byId('revisit-ended')).toBeNull();
    expect(byId('trust-ended')).toBeNull();
    expect(claimsDeletion()).toBe(false);
  });

  it('reports plain failures when the API base is wrong and every path answers 404', async () => {
    const wrongBase = (async () =>
      new Response('404 page not found', { status: 404 })) as typeof globalThis.fetch;
    await mount('', ['en-US'], live(wrongBase));
    expect(app?.state().phase).toBe('error');
    byId('trust-delete').click();
    byId('trust-delete-confirm').click();
    await settle();
    expect(text('.trust .status')).toBe(
      "This page got no confirmation that your results were deleted. The server may still keep them. Try again with “Delete my results” to delete what this browser's cookies reach.",
    );
    byId('revisit-start').click();
    await settle();
    expect(text('#revisit [role="alert"]')).toBe('That did not work. Please try again.');
    expect(app?.state().trust.ended).toBeNull();
    expect(claimsDeletion()).toBe(false);
  });
});

describe('the end of a visit, whatever the order of answers', () => {
  const complete = generateReport('windows-chrome');
  const partial = generateReport('windows-chrome', { layers: ['network'] });
  const test = {
    testId: 'rt_abcdefghijklmnopqrstuv',
    createdAt: NOW.toISOString(),
    expiresAt: new Date(NOW.getTime() + 900_000).toISOString(),
  };
  const comparison = generateRevisitResult('windows-chrome', test.testId, 30);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  // Several turns of the event loop: every answer sent so far has been taken in.
  const flush = async () => {
    for (let i = 0; i < 5; i++) await settle();
  };

  /** A server whose answers the test sends one by one, in the order it chooses. */
  function scripted() {
    const waiting: { key: string; answer: (response: Response) => void }[] = [];
    const requests: string[] = [];
    const sleeping: (() => void)[] = [];
    let bodyArrives: () => void = () => {};
    const fetch = ((url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        // Like fetch: a request whose signal is already aborted is never sent.
        if (init?.signal?.aborted) {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        const entry = {
          key: `${init?.method ?? 'GET'} ${String(url).replace(/^\/api/, '')}`,
          answer: resolve,
        };
        requests.push(entry.key);
        waiting.push(entry);
        init?.signal?.addEventListener('abort', () => {
          const index = waiting.indexOf(entry);
          if (index >= 0) waiting.splice(index, 1);
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      })) as typeof globalThis.fetch;
    // Polling waits until the test lets the next poll go.
    const sleep = (_ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new DataSourceError('aborted', 'aborted'));
          return;
        }
        sleeping.push(resolve);
        signal.addEventListener('abort', () => reject(new DataSourceError('aborted', 'aborted')));
      });
    const server = {
      requests,
      source: () => new LiveDataSource({ apiBase: '/api', fetch, sleep }),
      waits: (key: string) => waiting.some((entry) => entry.key === key),
      /** Sends the answer to the oldest request of this kind that still waits. */
      async answer(key: string, response: Response) {
        const index = waiting.findIndex((entry) => entry.key === key);
        const waits = waiting.map((entry) => entry.key).join(', ');
        if (index < 0) throw new Error(`no request waits for ${key}; waiting: ${waits}`);
        waiting.splice(index, 1)[0]?.answer(response);
        await flush();
      },
      /** Answers with headers only: the body arrives when `bodyArrives` is called. */
      async answerSlowly(key: string, body: unknown) {
        const late = new Promise((resolve) => {
          bodyArrives = () => resolve(body);
        });
        const response = { ok: true, status: 200, headers: new Headers(), json: () => late };
        await server.answer(key, response as unknown as Response);
      },
      async bodyArrives() {
        bodyArrives();
        await flush();
      },
      async nextPoll() {
        sleeping.shift()?.();
        await flush();
      },
    };
    return server;
  }
  type Server = ReturnType<typeof scripted>;
  type Step = (server: Server) => Promise<void>;

  // What happens, one step at a time.
  const sessionOpens: Step = (s) => s.answer('POST /session', new Response(null, { status: 204 }));
  const reportArrives =
    (report = complete): Step =>
    (s) =>
      s.answer('GET /v1/report', json(report));
  const reportFails =
    (status: number): Step =>
    (s) =>
      s.answer('GET /v1/report', new Response('{}', { status }));
  const reportIsOnItsWay: Step = (s) => s.answerSlowly('GET /v1/report', complete);
  const reportBodyArrives: Step = (s) => s.bodyArrives();
  const nextPoll: Step = (s) => s.nextPoll();
  const visitorDeletes: Step = async () => {
    byId('trust-delete').click();
    byId('trust-delete-confirm').click();
    await flush();
  };
  const deletionIsAnswered: Step = (s) => s.answer('DELETE /v1/report', json(NOTHING_STORED));
  const visitorStartsTest: Step = async () => {
    byId('revisit-start').click();
    await flush();
  };
  const testStarts: Step = (s) => s.answer('POST /v1/revisit-tests', json(test, 201));
  const visitorContributes: Step = async () => {
    byId<HTMLInputElement>('trust-contribute').click();
    await flush();
  };
  const contributionIsStored: Step = (s) =>
    s.answer(
      'PUT /v1/report/contribution',
      json({ ...complete.storage, contributing: true, retainUntil: '2027-01-01T10:00:00.000Z' }),
    );
  const comparisonArrives: Step = (s) =>
    s.answer(`GET /v1/revisit-tests/${test.testId}/result`, json(comparison));
  // Checks on the way.
  const deletionWaitsForTheSession: Step = async (s) => {
    expect(s.waits('POST /session')).toBe(true);
    expect(s.requests).not.toContain('DELETE /v1/report');
  };
  const itIsAFailureToLoadSoFar: Step = async () => {
    expect(app?.state().phase).toBe('error');
    expect(app?.state().trust.ended).toBeNull();
  };
  const theTestLinkIsShown: Step = async () => {
    expect(byId('revisit-link')).not.toBeNull();
    expect(document.body.textContent).toContain('Your fingerprint is kept');
  };
  const theContributionIsShown: Step = async () => {
    expect(document.body.textContent).toContain('You contribute these results');
  };
  const returning = {
    ...complete,
    storage: {
      ...complete.storage,
      earlierContributions: { sessions: 2, retainUntil: '2026-12-20T08:00:00.000Z' },
    },
  };
  const theEarlierContributionsAreShown: Step = async () => {
    expect(document.body.textContent).toContain('Results you contributed on 2 earlier visits');
    expect(byId('trust-withdraw')).not.toBeNull();
  };
  const visitorWithdraws: Step = async () => {
    byId('trust-withdraw').click();
    await flush();
  };
  // Neither cookie reaches anything any more: another tab deleted everything, or the cookies
  // were cleared. The server answers an opt-out with 404 only then.
  const withdrawalFindsNothing: Step = (s) =>
    s.answer('PUT /v1/report/contribution', new Response('{}', { status: 404 }));
  // The visitor cookie still reached the earlier contributions, and they are withdrawn.
  const withdrawalIsAnswered: Step = (s) =>
    s.answer('PUT /v1/report/contribution', json(NOTHING_STORED));
  // "Not found" for a session the page has proof of: its hour ended, the cookies were cleared, or
  // another tab deleted it. The page cannot tell which.
  const notFound = () => new Response('{}', { status: 404 });
  const optInFindsNoSession: Step = (s) => s.answer('PUT /v1/report/contribution', notFound());
  const testFindsNoSession: Step = (s) => s.answer('POST /v1/revisit-tests', notFound());
  // A plain failure: while the visit goes on, the page asks the visitor to try again.
  const optInFails: Step = (s) =>
    s.answer('PUT /v1/report/contribution', new Response('{}', { status: 500 }));
  const untickFails = optInFails;
  const returningPartial = { ...partial, storage: returning.storage };

  const said = i18n('en').t.trust;
  const statusLines = () =>
    [...document.querySelectorAll('.trust-status')].map((line) => line.textContent);
  const LAST_LISTED =
    'The server last listed results you contributed on 2 earlier visits, kept in the research dataset until Dec 20, 2026. That may have changed since.';
  // This visit's contribution, once the visit has ended.
  const CONTRIBUTED =
    "The server last said that it keeps these results in the research dataset until Jan 1, 2027. That may have changed since. “Withdraw all my contributions” or “Delete my results” removes them if this browser's cookies still reach them.";
  // What a storage action that failed says once the visit has ended, whichever came first: only
  // that it was not confirmed, what may be true, and what can still be done.
  const OPT_IN_FAILED =
    "This page got no confirmation that your results were contributed. They may have been, and would then be kept for 30 days. Use “Delete my results” to delete what this browser's cookies reach.";
  const WITHDRAW_FAILED =
    "This page got no confirmation that your contributions were withdrawn. They may still be in the research dataset. Try again with “Withdraw all my contributions”, or use “Delete my results” to delete what this browser's cookies reach.";
  const DELETE_FAILED =
    "This page got no confirmation that your results were deleted. The server may still keep them. Try again with “Delete my results” to delete what this browser's cookies reach.";
  const theEarlierContributionsAreLastListed: Step = async () => {
    expect(statusLines()).toEqual([LAST_LISTED]);
    expect(byId<HTMLButtonElement>('trust-withdraw').disabled).toBe(false);
  };
  // After a storage action that failed, the panel says only that it was not confirmed, nothing
  // about what is kept, and every control that it names is there.
  const UNCONFIRMED = /^This page got no confirmation/;
  const theNamedControlsAreThere = () => {
    expect(text('.trust .status')).toMatch(UNCONFIRMED);
    expect(statusLines()).toEqual([]);
    expect(document.querySelector('.trust')?.textContent).not.toMatch(KEPT);
    const names = [...text('.trust .status').matchAll(/“([^”]+)”/g)].map(([, name]) => name);
    expect(names).toContain('Delete my results');
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.trust button')];
    const offered = buttons.filter((b) => !b.disabled).map((b) => b.textContent);
    expect(offered).toEqual(expect.arrayContaining(names));
  };
  const theVisitorIsAskedToTryAgain: Step = async () => {
    theNamedControlsAreThere();
    expect(text('.trust .status')).toContain('Try again');
    expect(byId<HTMLInputElement>('trust-contribute').disabled).toBe(false);
  };
  const theBoxIsStillTicked: Step = async () => {
    expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(true);
  };
  // The visit goes on, back to its own hour, with nothing contributed.
  const untickWorks: Step = (s) => s.answer('PUT /v1/report/contribution', json(complete.storage));
  const contributionIsStoredWithEarlierOnes: Step = (s) =>
    s.answer(
      'PUT /v1/report/contribution',
      json({ ...returning.storage, contributing: true, retainUntil: '2027-01-01T10:00:00.000Z' }),
    );
  const KEPT =
    /the server keeps them until|You contribute these results|Your fingerprint is kept|hour is over/;

  /** What an ended visit shows. */
  interface Ended {
    readonly ended: 'gone' | 'unreached';
    /** The status message under the controls. */
    readonly status: string;
    /** The earlier contributions stay listed, as the server last listed them. */
    readonly lastListed: boolean;
    /** The server last said that this visit contributes: so does the page. */
    readonly contributed?: boolean;
    /** Whether a report stays on the page; unchecked when not given. */
    readonly report?: boolean;
  }

  /** Checks what holds for every ended visit, whatever the order of answers that led there. */
  async function expectEnded(server: Server, expected: Ended) {
    // Loading has stopped: nothing is still awaited, and no request follows.
    expect(app?.state().phase).not.toBe('loading');
    expect(document.querySelectorAll('[aria-busy="true"]')).toHaveLength(0);
    const sent = server.requests.length;
    await server.nextPoll();
    await server.nextPoll();
    expect(server.requests).toHaveLength(sent);
    // Nothing is shown as kept for this visit, and the page claims nothing about what the server
    // keeps: it lists at most contributions, as the server last listed them. A visit that
    // contributed does not show an unticked box, as if it did not.
    expect(document.body.textContent).not.toMatch(KEPT);
    expect(byId('revisit-link')).toBeNull();
    const listed = [
      ...(expected.contributed ? [CONTRIBUTED] : []),
      ...(expected.lastListed ? [LAST_LISTED] : []),
    ];
    if (UNCONFIRMED.test(expected.status)) theNamedControlsAreThere();
    else expect(statusLines()).toEqual(listed);
    expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(expected.contributed ?? false);
    // What needs the session is not offered, and nothing asks to try it again. Withdrawing needs
    // only the visitor cookie, so it is offered while contributions are listed.
    expect(byId<HTMLInputElement>('trust-contribute').disabled).toBe(true);
    expect(byId('revisit-start')).toBeNull();
    expect(app?.state().revisitStart).toEqual({ phase: 'idle' });
    expect(document.querySelector('#revisit [role="alert"]')).toBeNull();
    if (listed.length) expect(byId<HTMLButtonElement>('trust-withdraw').disabled).toBe(false);
    else expect(byId('trust-withdraw')).toBeNull();
    expect(app?.state().trust.busy).toBe(false);
    // The verdict, set once: `gone` only after this page's own deletion of a session it had
    // proof of. The notes and the status message say no more than the answers prove.
    expect(app?.state().trust.ended).toBe(expected.ended);
    const note = expected.ended === 'gone' ? said.ended : said.endedUnreached;
    expect(text('#trust-ended')).toBe(note);
    expect(text('#revisit-ended')).toBe(note);
    expect(text('.trust .status')).toBe(expected.status);
    // A report that arrived after the visit ended did not bring it back; one that arrived before
    // it stays, as the results the page already showed.
    if (expected.report !== undefined) expect(app?.state().report !== null).toBe(expected.report);
  }

  /** What a case expects beyond the invariants. */
  interface Expect {
    /** Whether a report stays on the page: one that arrived before the visit ended does. */
    readonly report: boolean;
    /** The status message under the controls; by default the answer to the deletion. */
    readonly status?: string;
    /** The earlier contributions stay, as the server last listed them. */
    readonly lastListed?: boolean;
    /** This visit's contribution stays, as the server last confirmed it. */
    readonly contributed?: boolean;
  }

  it.each<[string, 'gone' | 'unreached', string, Step[], Expect]>([
    // An opt-out answered "not found": neither cookie reaches anything.
    [
      'a withdrawal is answered 404 after another tab deleted everything',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(returning),
        theEarlierContributionsAreShown,
        visitorWithdraws,
        withdrawalFindsNothing,
      ],
      { report: true, status: said.withdrawUnreached },
    ],
    [
      'unticking a contribution is answered 404 after the cookies were cleared',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(returning),
        visitorContributes,
        contributionIsStored,
        theContributionIsShown,
        visitorContributes,
        withdrawalFindsNothing,
      ],
      { report: true, status: said.withdrawUnreached },
    ],
    [
      'the cookies were cleared: unticking is answered 404, then the deletion reaches nothing',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorContributes,
        contributionIsStored,
        theContributionIsShown,
        visitorContributes,
        withdrawalFindsNothing,
        visitorDeletes,
        deletionIsAnswered,
      ],
      { report: true },
    ],
    // Any other "not found" for a proven session: the page cannot tell why.
    [
      'the cookies were cleared: a test start is answered 404',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorContributes,
        contributionIsStored,
        theContributionIsShown,
        visitorStartsTest,
        testFindsNoSession,
      ],
      { report: true, status: '', contributed: true },
    ],
    [
      'the cookies were cleared: an opt-in is answered 404',
      'unreached',
      '',
      [sessionOpens, reportArrives(), visitorContributes, optInFindsNoSession],
      { report: true, status: '' },
    ],
    [
      'the cookies were cleared: a poll is answered 404',
      'unreached',
      '',
      [sessionOpens, reportArrives(partial), nextPoll, reportFails(404)],
      { report: true, status: '' },
    ],
    // A failure asked the visitor to try again. Once the visit has ended, the box is off: the
    // failure is still reported, but nothing asks to try the box again.
    [
      'an opt-in fails, then a test start is answered 404',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorContributes,
        optInFails,
        theVisitorIsAskedToTryAgain,
        visitorStartsTest,
        testFindsNoSession,
      ],
      { report: true, status: OPT_IN_FAILED },
    ],
    [
      'an opt-in fails, then a poll is answered 404',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(partial),
        visitorContributes,
        optInFails,
        theVisitorIsAskedToTryAgain,
        nextPoll,
        reportFails(404),
      ],
      { report: true, status: OPT_IN_FAILED },
    ],
    // A failed untick must not look like one that worked: the contribution may still be there.
    [
      'an opt-in succeeds, the untick fails, then a test start is answered 404',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorContributes,
        contributionIsStored,
        visitorContributes,
        untickFails,
        theVisitorIsAskedToTryAgain,
        theBoxIsStillTicked,
        visitorStartsTest,
        testFindsNoSession,
      ],
      { report: true, status: WITHDRAW_FAILED, contributed: true },
    ],
    [
      'an opt-in succeeds, the untick fails, then a poll is answered 404',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(partial),
        visitorContributes,
        contributionIsStored,
        visitorContributes,
        untickFails,
        theVisitorIsAskedToTryAgain,
        theBoxIsStillTicked,
        nextPoll,
        reportFails(404),
      ],
      { report: true, status: WITHDRAW_FAILED, contributed: true },
    ],
    [
      'an opt-in succeeds, the untick works, then a test start is answered 404',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorContributes,
        contributionIsStored,
        visitorContributes,
        untickWorks,
        visitorStartsTest,
        testFindsNoSession,
      ],
      { report: true, status: '' },
    ],
    [
      'the untick fails, the withdrawal then works, and a test start is answered 404',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(returning),
        visitorContributes,
        contributionIsStoredWithEarlierOnes,
        visitorContributes,
        untickFails,
        visitorWithdraws,
        untickWorks,
        visitorStartsTest,
        testFindsNoSession,
      ],
      { report: true, status: said.withdrawn },
    ],
    // The other order: the visit ends while the action is under way, and then it fails. It is
    // reported in the same words.
    [
      'a poll is answered 404 while an opt-in is under way, and then the opt-in fails',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(partial),
        visitorContributes,
        nextPoll,
        reportFails(404),
        optInFails,
      ],
      { report: true, status: OPT_IN_FAILED },
    ],
    [
      'a test start is answered 404 while an opt-in is under way, and then the opt-in fails',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorContributes,
        visitorStartsTest,
        testFindsNoSession,
        optInFails,
      ],
      { report: true, status: OPT_IN_FAILED },
    ],
    [
      'an opt-in succeeds, a poll is answered 404 while the untick is under way, and the untick fails',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(partial),
        visitorContributes,
        contributionIsStored,
        visitorContributes,
        nextPoll,
        reportFails(404),
        untickFails,
      ],
      { report: true, status: WITHDRAW_FAILED, contributed: true },
    ],
    [
      'an opt-in succeeds, a test start is answered 404 while the untick is under way, and the untick fails',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorContributes,
        contributionIsStored,
        visitorContributes,
        visitorStartsTest,
        testFindsNoSession,
        untickFails,
      ],
      { report: true, status: WITHDRAW_FAILED, contributed: true },
    ],
    [
      'the session expired: a poll is answered 404, and the earlier contributions stay listed',
      'unreached',
      '',
      [sessionOpens, reportArrives(returningPartial), nextPoll, reportFails(404)],
      { report: true, status: '', lastListed: true },
    ],
    [
      'the session expired: a test start is answered 404, and the visitor cookie still withdraws',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(returning),
        visitorStartsTest,
        testFindsNoSession,
        theEarlierContributionsAreLastListed,
        visitorWithdraws,
        withdrawalIsAnswered,
      ],
      { report: true, status: said.withdrawn },
    ],
    [
      'another tab deleted everything: an opt-in is answered 404, then the withdrawal',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(returning),
        theEarlierContributionsAreShown,
        visitorContributes,
        optInFindsNoSession,
        theEarlierContributionsAreLastListed,
        visitorWithdraws,
        withdrawalFindsNothing,
      ],
      { report: true, status: said.withdrawUnreached },
    ],
    [
      'a test start is answered 404, then the deletion',
      'unreached',
      '',
      [
        sessionOpens,
        reportArrives(returning),
        visitorStartsTest,
        testFindsNoSession,
        theEarlierContributionsAreLastListed,
        visitorDeletes,
        deletionIsAnswered,
      ],
      { report: true },
    ],
    // This page's own deletion, of a session it has proof of.
    [
      'a poll is answered 404 before the answer to the deletion',
      'gone',
      '',
      [
        sessionOpens,
        reportArrives(partial),
        visitorDeletes,
        nextPoll,
        reportFails(404),
        deletionIsAnswered,
      ],
      { report: true },
    ],
    [
      'a test start is answered 404 before the answer to the deletion',
      'gone',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorStartsTest,
        visitorDeletes,
        testFindsNoSession,
        deletionIsAnswered,
      ],
      { report: true },
    ],
    [
      'the report arrives, then the deletion is answered',
      'gone',
      '',
      [sessionOpens, reportArrives(), visitorDeletes, deletionIsAnswered],
      { report: true },
    ],
    [
      'a partial report arrives and polling goes on when the deletion is answered',
      'gone',
      '',
      [sessionOpens, reportArrives(partial), visitorDeletes, deletionIsAnswered],
      { report: true },
    ],
    [
      'the report fails, a test starts, then the deletion is answered',
      'gone',
      '',
      [
        sessionOpens,
        reportFails(500),
        visitorStartsTest,
        testStarts,
        theTestLinkIsShown,
        visitorDeletes,
        deletionIsAnswered,
      ],
      { report: false },
    ],
    [
      'a test is running when the deletion is answered',
      'gone',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorStartsTest,
        testStarts,
        theTestLinkIsShown,
        visitorDeletes,
        deletionIsAnswered,
      ],
      { report: true },
    ],
    [
      'the visit is contributed, then deleted',
      'gone',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorContributes,
        contributionIsStored,
        theContributionIsShown,
        visitorDeletes,
        deletionIsAnswered,
      ],
      { report: true },
    ],
    [
      'a returning contributor deletes everything',
      'gone',
      '',
      [
        sessionOpens,
        reportArrives(returning),
        theEarlierContributionsAreShown,
        visitorDeletes,
        deletionIsAnswered,
      ],
      { report: true },
    ],
    [
      'a test start is answered after the deletion',
      'gone',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorStartsTest,
        visitorDeletes,
        deletionIsAnswered,
        testStarts,
      ],
      { report: true },
    ],
    [
      'a test start is answered 404 after the deletion',
      'gone',
      '',
      [
        sessionOpens,
        reportArrives(),
        visitorStartsTest,
        visitorDeletes,
        deletionIsAnswered,
        testFindsNoSession,
      ],
      { report: true },
    ],
    [
      'opened from a test link: the report fails, the comparison arrives, then the deletion',
      'gone',
      `?revisit=${test.testId}`,
      [sessionOpens, reportFails(500), comparisonArrives, visitorDeletes, deletionIsAnswered],
      { report: false },
    ],
    // A deletion answered for a session the page has no proof of.
    [
      'the deletion is answered while the first report is still on its way',
      'unreached',
      '',
      [sessionOpens, visitorDeletes, reportIsOnItsWay, deletionIsAnswered, reportBodyArrives],
      { report: false },
    ],
    [
      'the deletion is asked for before the session has opened',
      'unreached',
      '',
      [
        visitorDeletes,
        deletionWaitsForTheSession,
        sessionOpens,
        reportIsOnItsWay,
        deletionIsAnswered,
        reportBodyArrives,
      ],
      { report: false },
    ],
    [
      'the browser keeps no cookie: the report is not found and the deletion finds nothing',
      'unreached',
      '',
      [sessionOpens, reportFails(404), itIsAFailureToLoadSoFar, visitorDeletes, deletionIsAnswered],
      { report: false },
    ],
    [
      'the first report is not found while the deletion is under way',
      'unreached',
      '',
      [sessionOpens, visitorDeletes, reportFails(404), itIsAFailureToLoadSoFar, deletionIsAnswered],
      { report: false },
    ],
    [
      'the report fails and the deletion is answered',
      'unreached',
      '',
      [sessionOpens, reportFails(500), visitorDeletes, deletionIsAnswered],
      { report: false },
    ],
    [
      'no report, and a test start is answered after the deletion',
      'unreached',
      '',
      [
        sessionOpens,
        reportFails(500),
        visitorStartsTest,
        visitorDeletes,
        deletionIsAnswered,
        testStarts,
      ],
      { report: false },
    ],
  ])('%s: the visit is %s', async (_name, ended, search, steps, expected) => {
    const server = scripted();
    start(`${search ? `${search}&` : '?'}lang=en`, ['en-US'], server.source);
    await flush();
    for (const step of steps) await step(server);
    await expectEnded(server, {
      ended,
      status: expected.status ?? said.deleted,
      lastListed: expected.lastListed ?? false,
      contributed: expected.contributed ?? false,
      report: expected.report,
    });
  });

  // Every action that can still be under way when the visit ends, against every end it can meet,
  // in both orders of their answers. A storage action runs alone (the panel is busy meanwhile), so
  // it meets the ends that come from elsewhere: a poll or a test start that finds no session. A
  // test start meets those and every storage action that ends the visit; the comparison of a test
  // link starts once loading is over, so it meets all of them but a poll.
  describe('every action under way against every end of the visit, in both orders', () => {
    const PUT = 'PUT /v1/report/contribution';
    const DELETE = 'DELETE /v1/report';
    const START = 'POST /v1/revisit-tests';
    const POLL = 'GET /v1/report';
    const COMPARISON = `GET /v1/revisit-tests/${test.testId}/result`;
    const status = (code: number) => () => new Response('{}', { status: code });
    const optedIn = {
      ...returning.storage,
      contributing: true,
      retainUntil: '2027-01-01T10:00:00.000Z',
    };
    const optedOut = { ...returning.storage, earlierContributions: null };
    const tr = i18n('en').t.revisit;

    type Outcome = 'succeeds' | 'is not found' | 'fails';
    const OUTCOMES: readonly Outcome[] = ['succeeds', 'is not found', 'fails'];
    const failure = (outcome: Exclude<Outcome, 'succeeds'>) =>
      status(outcome === 'is not found' ? 404 : 500)();

    /** Answers a request that ends the visit; only a poll stops waiting, once the visit ended. */
    const answerIfWaiting =
      (key: string, response: () => Response): Step =>
      async (s) => {
        if (s.waits(key)) await s.answer(key, response());
        else expect([key, app?.state().trust.ended]).toEqual([POLL, expect.any(String)]);
      };
    const run = async (search: string, steps: readonly Step[]) => {
      const server = scripted();
      start(`${search}lang=en`, ['en-US'], server.source);
      await flush();
      for (const step of steps) await step(server);
      return server;
    };
    // Earlier contributions are listed, so that Withdraw is offered, and loading goes on, so that
    // a poll can still find the session gone.
    const opens: Step[] = [sessionOpens, reportArrives(returningPartial)];

    /** A storage action of the trust panel, and what the page may say of its answers. */
    interface ActionCase {
      readonly name: string;
      readonly key: string;
      readonly starts: readonly Step[];
      readonly success: () => Response;
      /** "Not found" means that neither cookie reaches anything. */
      readonly optOut: boolean;
      readonly deletes: boolean;
      /** What the page says when the server answers it. */
      readonly done: string;
      /** Its answer lists earlier contributions. */
      readonly listsEarlier: boolean;
      /** The outcome after which the server last said that the visit contributes. */
      readonly contributesWhenIt: Outcome | null;
      /** What the ended visit says when it failed, before the end or after it. */
      readonly failedOnceEnded: string;
    }
    const STORAGE_ACTIONS: readonly ActionCase[] = [
      {
        name: 'an opt-in',
        contributesWhenIt: 'succeeds',
        key: PUT,
        starts: [visitorContributes],
        success: () => json(optedIn),
        optOut: false,
        deletes: false,
        done: '',
        listsEarlier: true,
        failedOnceEnded: OPT_IN_FAILED,
      },
      {
        name: 'an untick',
        contributesWhenIt: 'fails',
        key: PUT,
        starts: [visitorContributes, (s) => s.answer(PUT, json(optedIn)), visitorContributes],
        success: () => json(optedOut),
        optOut: true,
        deletes: false,
        done: said.withdrawn,
        listsEarlier: false,
        // Withdraw is offered: the opt-in's answer listed earlier contributions.
        failedOnceEnded: WITHDRAW_FAILED,
      },
      {
        name: 'a withdrawal',
        contributesWhenIt: null,
        key: PUT,
        starts: [visitorWithdraws],
        success: () => json(optedOut),
        optOut: true,
        deletes: false,
        done: said.withdrawn,
        listsEarlier: false,
        failedOnceEnded: WITHDRAW_FAILED,
      },
      {
        name: 'a deletion',
        contributesWhenIt: null,
        key: DELETE,
        starts: [visitorDeletes],
        success: () => json(NOTHING_STORED),
        optOut: false,
        deletes: true,
        done: said.deleted,
        listsEarlier: false,
        failedOnceEnded: DELETE_FAILED,
      },
    ];

    /**
     * What an ended visit shows when a storage action meets an end that finds no session. The
     * order of their answers does not matter: the end leaves it to this page's own deletion how
     * the visit ended.
     */
    const afterStorageAction = (action: ActionCase, outcome: Outcome): Ended => {
      const contributed = outcome === action.contributesWhenIt;
      if (outcome === 'succeeds') {
        return {
          ended: action.deletes ? 'gone' : 'unreached',
          status: action.done,
          lastListed: action.listsEarlier,
          contributed,
        };
      }
      if (outcome === 'is not found' && action.optOut) {
        return { ended: 'unreached', status: said.withdrawUnreached, lastListed: false };
      }
      // An opt-in that finds no session stored nothing, which the note says. The demo API never
      // answers a deletion that way: nothing was deleted, as far as the page knows.
      if (outcome === 'is not found' && !action.deletes) {
        return { ended: 'unreached', status: '', lastListed: true };
      }
      return { ended: 'unreached', status: action.failedOnceEnded, lastListed: true, contributed };
    };

    for (const end of [
      { name: 'a poll', key: POLL, starts: [nextPoll] },
      { name: 'a test start', key: START, starts: [visitorStartsTest] },
    ]) {
      for (const action of STORAGE_ACTIONS) {
        for (const outcome of OUTCOMES) {
          for (const actionFirst of [true, false]) {
            const order = actionFirst ? 'the action is answered first' : 'the end comes first';
            it(`${end.name} finds no session while ${action.name} is under way that ${outcome}; ${order}`, async () => {
              const answered: Step = (s) =>
                s.answer(action.key, outcome === 'succeeds' ? action.success() : failure(outcome));
              const ends = answerIfWaiting(end.key, status(404));
              const server = await run('?', [
                ...opens,
                ...action.starts,
                ...end.starts,
                ...(actionFirst ? [answered, ends] : [ends, answered]),
              ]);
              await expectEnded(server, afterStorageAction(action, outcome));
            });
          }
        }
      }
    }

    /** Ends of the visit that a test start or a comparison can meet, and what each leaves. */
    interface End extends Ended {
      readonly name: string;
      readonly key: string;
      readonly starts: readonly Step[];
      readonly response: () => Response;
    }
    const pollEnds: End = {
      name: 'a poll finds no session',
      key: POLL,
      starts: [nextPoll],
      response: status(404),
      ended: 'unreached',
      status: '',
      lastListed: true,
    };
    const startEnds: End = {
      ...pollEnds,
      name: 'a test start finds no session',
      key: START,
      starts: [visitorStartsTest],
    };
    const storageEnds: readonly End[] = [
      {
        name: 'the deletion is answered',
        key: DELETE,
        starts: [visitorDeletes],
        response: () => json(NOTHING_STORED),
        ended: 'gone',
        status: said.deleted,
        lastListed: false,
      },
      {
        name: 'an opt-in finds no session',
        key: PUT,
        starts: [visitorContributes],
        response: status(404),
        ended: 'unreached',
        status: '',
        lastListed: true,
      },
      {
        name: 'a withdrawal finds nothing',
        key: PUT,
        starts: [visitorWithdraws],
        response: status(404),
        ended: 'unreached',
        status: said.withdrawUnreached,
        lastListed: false,
      },
    ];

    for (const end of [pollEnds, ...storageEnds]) {
      for (const outcome of OUTCOMES) {
        for (const startFirst of [true, false]) {
          const order = startFirst ? 'the test start is answered first' : 'the end comes first';
          it(`${end.name} while a test start is under way that ${outcome}; ${order}`, async () => {
            const answered: Step = (s) =>
              s.answer(START, outcome === 'succeeds' ? json(test, 201) : failure(outcome));
            const ends = answerIfWaiting(end.key, end.response);
            const server = await run('?', [
              ...opens,
              visitorStartsTest,
              ...end.starts,
              ...(startFirst ? [answered, ends] : [ends, answered]),
            ]);
            // A test start that finds no session ends the visit itself, and its verdict stays;
            // it waits for this page's own deletion though.
            const startEnded = startFirst && outcome === 'is not found' && end.key !== DELETE;
            await expectEnded(server, { ...end, ended: startEnded ? 'unreached' : end.ended });
          });
        }
      }
    }

    // `changesAtEnd`: the end of the visit changes what the comparison says.
    const COMPARISON_OUTCOMES = [
      { name: 'arrives', response: () => json(comparison), alert: null, changesAtEnd: false },
      { name: 'is not found', response: status(404), alert: tr.notFoundReload, changesAtEnd: true },
      { name: 'has expired', response: status(410), alert: tr.expiredReload, changesAtEnd: true },
      { name: 'is not ready', response: status(409), alert: tr.checkNotReady, changesAtEnd: false },
      { name: 'fails', response: status(500), alert: tr.failed, changesAtEnd: false },
    ];

    for (const end of [startEnds, ...storageEnds]) {
      for (const outcome of COMPARISON_OUTCOMES) {
        for (const comparisonFirst of [true, false]) {
          const order = comparisonFirst
            ? 'the comparison is answered first'
            : 'the end comes first';
          it(`${end.name} while the comparison is under way and ${outcome.name}; ${order}`, async () => {
            const answered: Step = (s) => s.answer(COMPARISON, outcome.response());
            const ends = answerIfWaiting(end.key, end.response);
            let shownBeforeTheEnd: Element | null = null;
            const shown: Step = async () => {
              shownBeforeTheEnd = document.querySelector('#revisit-result');
            };
            const server = await run(`?revisit=${test.testId}&`, [
              sessionOpens,
              reportArrives(returning),
              async (s) => expect(s.waits(COMPARISON)).toBe(true),
              ...end.starts,
              ...(comparisonFirst ? [answered, shown, ends] : [ends, answered]),
            ]);
            await expectEnded(server, end);
            // The comparison stays, but no longer asks for a new test on this page: that needs a
            // reload now, whichever came first.
            const alert = document.querySelector('#revisit-result [role="alert"]');
            if (outcome.alert === null) {
              expect(alert).toBeNull();
              expect(document.querySelector('#revisit-result .revisit-outcome')).not.toBeNull();
            } else {
              expect(alert?.textContent).toBe(outcome.alert);
            }
            expect(document.body.textContent).not.toContain('Start a new one on this page');
            // The end rebuilds the comparison only where it changes the text: an alert rebuilt
            // with the same words would be read out again.
            if (comparisonFirst) {
              const now = document.querySelector('#revisit-result');
              if (outcome.changesAtEnd) expect(now).not.toBe(shownBeforeTheEnd);
              else expect(now).toBe(shownBeforeTheEnd);
            }
          });
        }
      }
    }
  });

  // What the server last answered about contributing while the visit was open, against every end.
  // (The matrix above has the answers that come after the end.)
  describe('every last answer about contributing against every end of the visit', () => {
    const PUT = 'PUT /v1/report/contribution';
    const answers =
      (response: () => Response): Step =>
      (s) =>
        s.answer(PUT, response());
    const fails = answers(() => new Response('{}', { status: 500 }));

    for (const listed of [false, true]) {
      const report = listed ? returningPartial : partial;
      const contributing = {
        ...report.storage,
        contributing: true,
        retainUntil: '2027-01-01T10:00:00.000Z',
      };
      const optsIn = [visitorContributes, answers(() => json(contributing))];
      const LAST_ANSWERS = [
        { name: 'not asked', steps: [], contributed: false, lastListed: listed, status: '' },
        { name: 'contributing', steps: optsIn, contributed: true, lastListed: listed, status: '' },
        {
          name: 'no longer contributing',
          steps: [
            ...optsIn,
            visitorContributes,
            answers(() => json({ ...report.storage, earlierContributions: null })),
          ],
          contributed: false,
          lastListed: false,
          status: listed ? said.withdrawn : '',
        },
        {
          name: 'unknown, as the opt-in failed',
          steps: [visitorContributes, fails],
          contributed: false,
          lastListed: listed,
          status: OPT_IN_FAILED,
        },
        {
          name: 'contributing, as the untick failed',
          steps: [...optsIn, visitorContributes, fails],
          contributed: true,
          lastListed: listed,
          status: WITHDRAW_FAILED,
        },
      ];
      for (const last of LAST_ANSWERS) {
        const nothing = { contributed: false, lastListed: false };
        const optsOut = last.contributed ? visitorContributes : visitorWithdraws;
        const ENDS: readonly {
          name: string;
          steps: Step[];
          expected: Ended;
          possible?: boolean;
        }[] = [
          {
            name: 'a poll finds no session',
            steps: [nextPoll, reportFails(404)],
            expected: { ended: 'unreached', ...last },
          },
          {
            name: 'a test start finds no session',
            steps: [visitorStartsTest, testFindsNoSession],
            expected: { ended: 'unreached', ...last },
          },
          {
            name: 'the deletion is answered',
            steps: [visitorDeletes, deletionIsAnswered],
            expected: { ended: 'gone', status: said.deleted, ...nothing },
          },
          {
            name: 'an opt-in finds no session',
            steps: [visitorContributes, optInFindsNoSession],
            // An opt-in that failed before may still have been stored.
            expected: {
              ended: 'unreached',
              ...last,
              status: last.status === OPT_IN_FAILED ? OPT_IN_FAILED : '',
            },
            possible: !last.contributed,
          },
          {
            name: 'an opt-out finds nothing',
            steps: [optsOut, withdrawalFindsNothing],
            expected: { ended: 'unreached', status: said.withdrawUnreached, ...nothing },
            possible: last.contributed || last.lastListed,
          },
          {
            name: 'an opt-out reaches contributions but no session',
            steps: [optsOut, withdrawalIsAnswered],
            expected: {
              ended: 'unreached',
              status: last.lastListed ? said.withdrawn : '',
              ...nothing,
            },
            possible: last.contributed || last.lastListed,
          },
        ];
        for (const end of ENDS.filter(({ possible = true }) => possible)) {
          const earlier = listed ? 'earlier contributions listed' : 'no earlier contributions';
          it(`${last.name}, ${earlier}: ${end.name}`, async () => {
            const server = scripted();
            start('?lang=en', ['en-US'], server.source);
            await flush();
            for (const step of [sessionOpens, reportArrives(report), ...last.steps, ...end.steps]) {
              await step(server);
            }
            await expectEnded(server, end.expected);
          });
        }
      }
    }
  });

  // Only the server's answer to a storage action settles one. From its start until then, a report
  // changes nothing the page shows about storage: whatever it says, while the request is under
  // way or after it failed.
  describe('every report while a storage action is unsettled', () => {
    const PUT = 'PUT /v1/report/contribution';
    const until = '2027-01-01T10:00:00.000Z';
    const base = returning.storage;
    const contributing = { ...base, contributing: true, retainUntil: until };
    const withdrawn = { ...base, earlierContributions: null };
    const optsIn: Step[] = [visitorContributes, (s) => s.answer(PUT, json(contributing))];
    /** The next poll brings a report with this storage state. */
    const reports =
      (storage: StorageState): Step =>
      async (s) => {
        await nextPoll(s);
        await reportArrives({ ...partial, storage })(s);
        expect(app?.state().report?.storage).toEqual(storage);
      };
    const shown = () => [
      document.querySelector('.trust')?.textContent,
      byId<HTMLInputElement>('trust-contribute').checked,
    ];
    const ACTIONS: readonly {
      readonly name: string;
      readonly key: string;
      readonly before: Step[];
      readonly act: Step;
      readonly ended: string;
      readonly contributed: boolean;
    }[] = [
      {
        name: 'an opt-in',
        key: PUT,
        before: [],
        act: visitorContributes,
        ended: OPT_IN_FAILED,
        contributed: false,
      },
      {
        name: 'an untick',
        key: PUT,
        before: optsIn,
        act: visitorContributes,
        ended: WITHDRAW_FAILED,
        contributed: true,
      },
      {
        name: 'a withdrawal',
        key: PUT,
        before: [],
        act: visitorWithdraws,
        ended: WITHDRAW_FAILED,
        contributed: false,
      },
      {
        name: 'a deletion',
        key: 'DELETE /v1/report',
        before: [],
        act: visitorDeletes,
        ended: DELETE_FAILED,
        contributed: false,
      },
    ];
    const STATES: readonly (readonly [string, StorageState])[] = [
      ['as it was', base],
      ['contributing', contributing],
      [
        'contributing, with no earlier contributions',
        { ...contributing, earlierContributions: null },
      ],
      ['not contributing, with no earlier contributions', withdrawn],
      ['half withdrawn', { ...base, retainUntil: until }],
      ['with a re-visit test', { ...base, revisitTest: test }],
    ];
    for (const action of ACTIONS) {
      const fails: Step = (s) => s.answer(action.key, new Response('{}', { status: 500 }));
      for (const [state, storage] of STATES) {
        for (const during of [true, false]) {
          const when = during ? 'under way' : 'unconfirmed';
          it(`${action.name} is ${when}, and a report shows the storage ${state}`, async () => {
            const server = scripted();
            start('?lang=en', ['en-US'], server.source);
            await flush();
            const before = [sessionOpens, reportArrives(returningPartial), ...action.before];
            for (const step of [...before, action.act, ...(during ? [] : [fails])]) {
              await step(server);
            }
            const was = shown();
            // While the request is under way, nothing has failed: what was confirmed last stays.
            if (during) expect(statusLines()).not.toEqual([]);
            await reports(storage)(server);
            expect(shown()).toEqual(was);
            if (during) await fails(server);
            theNamedControlsAreThere();
            // The box keeps the state confirmed last: using it again repeats the action.
            expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(action.contributed);
            await nextPoll(server);
            await reportFails(404)(server);
            await expectEnded(server, {
              ended: 'unreached',
              status: action.ended,
              lastListed: true,
              contributed: action.contributed,
            });
          });
        }
      }
    }

    it.each<[string, Step[], Step, StorageState]>([
      ['an opt-in', [], visitorContributes, contributing],
      ['an untick', optsIn, visitorContributes, withdrawn],
      ['a withdrawal', [], visitorWithdraws, withdrawn],
    ])('counts again once %s is answered at the second try', async (_name, before, act, answer) => {
      const server = scripted();
      start('?lang=en', ['en-US'], server.source);
      await flush();
      for (const step of [
        sessionOpens,
        reportArrives(returningPartial),
        ...before,
        act,
        (s: Server) => s.answer(PUT, new Response('{}', { status: 500 })),
        reports({ ...base, revisitTest: test }),
        act,
        (s: Server) => s.answer(PUT, json(answer)),
      ]) {
        await step(server);
      }
      expect(text('.trust .status')).not.toContain('no confirmation');
      expect(statusLines().join(' ')).not.toContain('Your fingerprint is kept');
      await reports({ ...answer, revisitTest: test })(server);
      expect(statusLines().join(' ')).toContain('Your fingerprint is kept');
      expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(answer.contributing);
    });

    it('takes no storage from the first report either, after a deletion that was not confirmed', async () => {
      const server = scripted();
      start('?lang=en', ['en-US'], server.source);
      await flush();
      for (const step of [
        sessionOpens,
        visitorDeletes,
        (s: Server) => s.answer('DELETE /v1/report', new Response('{}', { status: 500 })),
        reportArrives(),
      ]) {
        await step(server);
      }
      expect(app?.state().phase).toBe('done');
      expect(statusLines()).toEqual([]);
      expect(byId<HTMLInputElement>('trust-contribute').disabled).toBe(true);
      expect(text('.trust .status')).toBe(DELETE_FAILED);
    });
  });

  // Where focus goes when an answer closes the deletion question that had it.
  describe('focus when the deletion question closes', () => {
    const run = async (steps: readonly Step[]) => {
      const server = scripted();
      start('?lang=en', ['en-US'], server.source);
      await flush();
      for (const step of steps) await step(server);
      return document.activeElement?.id;
    };
    const asksToDelete: Step = async () => {
      byId('trust-delete').focus();
      byId('trust-delete').click();
      expect(document.activeElement?.id).toBe('trust-delete-group');
    };
    const confirms: Step = async () => {
      byId('trust-delete-confirm').focus();
      byId('trust-delete-confirm').click();
      await flush();
    };
    const ticks: Step = async (s) => {
      byId('trust-contribute').focus();
      await visitorContributes(s);
    };
    const deletionFails: Step = (s) =>
      s.answer('DELETE /v1/report', new Response('{}', { status: 500 }));
    const opens: Step[] = [sessionOpens, reportArrives()];
    const hasEnded: Step[] = [...opens, visitorStartsTest, testFindsNoSession];

    it.each<[string, Step[], string]>([
      ['a deletion fails', [...opens, asksToDelete, confirms, deletionFails], 'trust-delete'],
      [
        'a deletion fails after the visit ended',
        [...hasEnded, asksToDelete, confirms, deletionFails],
        'trust-delete',
      ],
      [
        'a deletion is answered after the visit ended',
        [...hasEnded, asksToDelete, confirms, deletionIsAnswered],
        'trust-delete',
      ],
      // Not the box: the space key would repeat the opt-in there.
      ['an opt-in fails', [...opens, ticks, asksToDelete, optInFails], 'trust-delete'],
      [
        'an opt-in fails after a test start ended the visit',
        [...opens, ticks, visitorStartsTest, testFindsNoSession, asksToDelete, optInFails],
        'trust-delete',
      ],
      [
        'the deletion ends the visit',
        [...opens, asksToDelete, confirms, deletionIsAnswered],
        'trust-ended',
      ],
      [
        'an opt-in finds no session and ends the visit',
        [...opens, ticks, asksToDelete, optInFindsNoSession],
        'trust-ended',
      ],
    ])('%s', async (_name, steps, focused) => {
      expect(await run(steps)).toBe(focused);
    });
  });

  it('goes on saying that an untick failed when the visitor looks at the deletion question', async () => {
    const lookAtTheQuestion = () => {
      byId('trust-delete').click();
      byId('trust-delete-cancel').click();
    };
    const server = scripted();
    start('?lang=en', ['en-US'], server.source);
    await flush();
    for (const step of [
      sessionOpens,
      reportArrives(),
      visitorContributes,
      contributionIsStored,
      visitorContributes,
      untickFails,
    ]) {
      await step(server);
    }
    lookAtTheQuestion();
    expect(text('.trust .status')).toBe(
      "This page got no confirmation that your contributions were withdrawn. They may still be in the research dataset. Try again, or use “Delete my results” to delete what this browser's cookies reach.",
    );
    expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(true);
    // Once the visit has ended, the box cannot try again, but Withdraw can.
    await visitorStartsTest(server);
    await testFindsNoSession(server);
    expect(text('.trust .status')).toBe(WITHDRAW_FAILED);
    lookAtTheQuestion();
    expect(text('.trust .status')).toBe(WITHDRAW_FAILED);
    app?.setLocale('ko');
    expect(text('.trust .status')).toBe(
      '기여가 철회되었다는 확인을 받지 못했습니다. 기여한 결과가 아직 연구 데이터셋에 남아 있을 수 있습니다. ‘내 기여 모두 철회’로 다시 시도하거나 ‘내 결과 삭제’로 이 브라우저의 쿠키가 닿는 데이터를 삭제할 수 있습니다.',
    );
  });

  it("keeps the comparison's alert in place when the end of the visit does not change it", async () => {
    const server = scripted();
    start(`?revisit=${test.testId}&lang=en`, ['en-US'], server.source);
    await flush();
    await sessionOpens(server);
    await reportArrives(returning)(server);
    await server.answer(
      `GET /v1/revisit-tests/${test.testId}/result`,
      new Response('{}', { status: 500 }),
    );
    const alert = document.querySelector('#revisit-result [role="alert"]');
    expect(alert?.textContent).toBe('The comparison could not be loaded.');
    await visitorStartsTest(server);
    await testFindsNoSession(server);
    expect(app?.state().trust.ended).toBe('unreached');
    // The same node: nothing new is inserted, so nothing is read out again.
    expect(document.querySelector('#revisit-result [role="alert"]')).toBe(alert);
  });

  it('lets no answer that arrives after the visit ended bring it back', async () => {
    const server = scripted();
    start('?lang=en', ['en-US'], server.source);
    await flush();
    await sessionOpens(server);
    await reportArrives(partial)(server);
    await visitorContributes(server);
    // While the contribution is on its way, the next poll no longer finds the session.
    await nextPoll(server);
    await reportFails(404)(server);
    expect(app?.state().trust.ended).toBe('unreached');
    // The contribution's answer, sent before the session went, still says it is stored: the page
    // says so, as the last thing it heard.
    await contributionIsStored(server);
    await expectEnded(server, {
      ended: 'unreached',
      status: '',
      lastListed: false,
      contributed: true,
    });
  });

  it('takes nothing from a source that still delivers after loading stopped', async () => {
    let deliver: () => void = () => {};
    const sample = new SampleDataSource({ persona: 'windows-chrome', seed: 1, now: () => NOW });
    const stubborn: DemoDataSource = {
      kind: 'live',
      // Ignores the abort signal and reports whenever the test says so.
      loadReport: (onUpdate) =>
        new Promise((resolve) => {
          deliver = () => {
            onUpdate(complete);
            resolve(complete);
          };
        }),
      setContribution: (contribute) => sample.setContribution(contribute),
      deleteResults: async () => NOTHING_STORED,
      startRevisitTest: () => sample.startRevisitTest(),
      checkRevisit: (testId) => sample.checkRevisit(testId),
    };
    start('?lang=en', ['en-US'], () => stubborn);
    await flush();
    byId('trust-delete').click();
    byId('trust-delete-confirm').click();
    await flush();
    deliver();
    await flush();
    expect(app?.state().report).toBeNull();
    expect(app?.state().trust.ended).toBe('unreached');
    expect(document.body.textContent).not.toMatch(KEPT);
    expect(byId('revisit-start')).toBeNull();
  });

  it('does not ask for the comparison once the visit has ended', async () => {
    const server = scripted();
    start(`?revisit=${test.testId}&lang=en`, ['en-US'], server.source);
    await flush();
    await sessionOpens(server);
    await reportArrives(partial)(server);
    await visitorDeletes(server);
    await deletionIsAnswered(server);
    expect(server.requests.filter((key) => key.includes('/revisit-tests/'))).toEqual([]);
    expect(text('#revisit-result [role="alert"]')).toBe('The comparison could not be loaded.');
  });

  it('lists the earlier contributions only as last listed once the session is not found', async () => {
    const sample = new SampleDataSource({
      persona: 'windows-chrome',
      seed: 1,
      delays: ZERO,
      now: () => NOW,
      earlierContributions: { sessions: 2, retainUntil: '2026-12-20T08:00:00.000Z' },
    });
    const expired: DemoDataSource = {
      kind: 'live',
      loadReport: (onUpdate, signal) => sample.loadReport(onUpdate, signal),
      // An hour later the session has expired: opting in finds no session. The visitor cookie
      // alone still reaches the earlier visits, so opting out withdraws them.
      setContribution: async (contribute) => {
        if (contribute) throw new DataSourceError('Not found.', 'not-found');
        return NOTHING_STORED;
      },
      deleteResults: () => sample.deleteResults(),
      startRevisitTest: () => sample.startRevisitTest(),
      checkRevisit: (testId) => sample.checkRevisit(testId),
    };
    const { root } = await mount('?lang=en', ['en-US'], () => expired);
    expect(statusLines().join(' ')).toContain('the server keeps them until');
    byId<HTMLInputElement>('trust-contribute').click();
    await flush();
    // "Not found" does not say why, so the page says neither that the visit was deleted nor that
    // the earlier contributions are still there.
    expect(app?.state().trust.ended).toBe('unreached');
    expect(text('#trust-ended')).toBe(said.endedUnreached);
    expect(statusLines()).toEqual([LAST_LISTED]);
    expect(byId<HTMLInputElement>('trust-contribute').disabled).toBe(true);
    // Withdrawing may still work with the visitor cookie alone (demo API), so it stays offered.
    const withdraw = byId<HTMLButtonElement>('trust-withdraw');
    expect(withdraw.disabled).toBe(false);
    const results = await axe.run(root, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
    withdraw.click();
    await flush();
    expect(text('.trust .status')).toBe(said.withdrawn);
    expect(statusLines()).toEqual([]);
    expect(byId('trust-withdraw')).toBeNull();
    expect(app?.state().trust.ended).toBe('unreached');
  });
});

describe('a visit past its hour', () => {
  it("judges the hour by the server's clock, not the browser's", async () => {
    // The browser's clock runs two hours fast; the server's report says it is 10:00 there.
    await mount('', ['en-US'], undefined, '/', () => new Date(NOW.getTime() + 2 * 3_600_000));
    const status = [...document.querySelectorAll('.trust-status')].map((p) => p.textContent);
    expect(status.join(' ')).toContain('the server keeps them until');
    expect(status.join(' ')).not.toContain('hour is over');
  });

  it('says the next sweep deletes it when the visitor opts out after the hour', async () => {
    let clock = NOW;
    const sample = new SampleDataSource({
      persona: 'windows-chrome',
      seed: 1,
      delays: ZERO,
      now: () => clock,
    });
    await mount(
      '',
      ['en-US'],
      () => sample,
      '/',
      () => clock,
    );
    byId<HTMLInputElement>('trust-contribute').click();
    await settle();
    // Two hours later, with the page still open, the visitor withdraws.
    clock = new Date(NOW.getTime() + 2 * 3_600_000);
    byId<HTMLInputElement>('trust-contribute').click();
    await settle();
    const status = [...document.querySelectorAll('.trust-status')].map((p) => p.textContent);
    expect(status).toEqual([
      "This visit's hour is over: the server deletes the results shortly, and the last raw files leave its disk within about 70 minutes.",
    ]);
    // By then the session is gone: contributing again finds none.
    byId<HTMLInputElement>('trust-contribute').click();
    await settle();
    expect(byId('trust-ended')).not.toBeNull();
  });
});

describe('a visit that has ended', () => {
  it('stops offering what needs the deleted session, and says why', async () => {
    await mount();
    byId('trust-delete').click();
    byId('trust-delete-confirm').click();
    await settle();
    expect(byId<HTMLInputElement>('trust-contribute').disabled).toBe(true);
    expect(text('#trust-ended')).toBe(
      'This visit ended with your deletion. Reload the page to start a new visit.',
    );
    expect(byId('revisit-start')).toBeNull();
    expect(text('#revisit-ended')).toContain('Reload the page to start a new visit.');
  });

  it('says the visit has ended when the server no longer knows the session', async () => {
    const sample = new SampleDataSource({ persona: 'windows-chrome', seed: 1, now: () => NOW });
    const gone = async (): Promise<never> => {
      throw new DataSourceError('Not found.', 'not-found');
    };
    const live: DemoDataSource = {
      kind: 'live',
      loadReport: (onUpdate, signal) => sample.loadReport(onUpdate, signal),
      // An hour after the visit, its session has expired on the server.
      setContribution: gone,
      deleteResults: () => sample.deleteResults(),
      startRevisitTest: gone,
      checkRevisit: (testId) => sample.checkRevisit(testId),
    };
    await mount('', ['en-US'], () => live);
    byId<HTMLInputElement>('trust-contribute').click();
    await settle();
    expect(text('#trust-ended')).toContain(
      "The server does not find this visit through this browser's cookies.",
    );
    expect(text('.trust .status')).not.toContain('Please try again');
    expect(byId<HTMLInputElement>('trust-contribute').disabled).toBe(true);
    expect(byId('revisit-start')).toBeNull();
  });

  it('ends the visit when a test cannot start for want of a session', async () => {
    const sample = new SampleDataSource({ persona: 'windows-chrome', seed: 1, now: () => NOW });
    const live: DemoDataSource = {
      kind: 'live',
      loadReport: (onUpdate, signal) => sample.loadReport(onUpdate, signal),
      setContribution: (contribute) => sample.setContribution(contribute),
      deleteResults: () => sample.deleteResults(),
      startRevisitTest: async () => {
        throw new DataSourceError('Not found.', 'not-found');
      },
      checkRevisit: (testId) => sample.checkRevisit(testId),
    };
    await mount('', ['en-US'], () => live);
    byId('revisit-start').focus();
    byId('revisit-start').click();
    await settle();
    expect(document.querySelector('#revisit [role="alert"]')).toBeNull();
    expect(document.activeElement?.id).toBe('revisit-ended');
    expect(byId<HTMLInputElement>('trust-contribute').disabled).toBe(true);
  });
});

describe('keyboard focus', () => {
  it('stays on the contribute box while the choice is saved', async () => {
    await mount();
    const box = byId<HTMLInputElement>('trust-contribute');
    box.focus();
    box.click();
    await settle();
    expect(document.activeElement?.id).toBe('trust-contribute');
    expect(byId<HTMLInputElement>('trust-contribute').checked).toBe(true);
  });

  it('moves to the deletion question, back on cancel, and to the outcome after deleting', async () => {
    await mount();
    byId('trust-delete').focus();
    byId('trust-delete').click();
    expect(document.activeElement?.id).toBe('trust-delete-group');
    byId('trust-delete-cancel').focus();
    byId('trust-delete-cancel').click();
    expect(document.activeElement?.id).toBe('trust-delete');
    byId('trust-delete').click();
    byId('trust-delete-confirm').focus();
    byId('trust-delete-confirm').click();
    await settle();
    expect(document.activeElement?.id).toBe('trust-ended');
  });

  it('moves to the test link once the test has started', async () => {
    await mount();
    byId('revisit-start').focus();
    byId('revisit-start').click();
    await settle();
    expect(document.activeElement?.id).toBe('revisit-link');
  });

  it('leaves focus where the visitor put it while an action runs', async () => {
    await mount();
    byId('revisit-start').focus();
    byId('revisit-start').click();
    byId('trust-delete').focus();
    await settle();
    expect(document.activeElement?.id).toBe('trust-delete');
  });
});

describe('uniqueness section', () => {
  const share = { canShare: false, status: '', onSave() {}, onShare() {}, onCopyLink() {} };
  const sample = generateReport('windows-chrome').uniqueness;
  if (!sample) throw new Error('the sample report has no uniqueness layer');
  const cells = (section: HTMLElement) =>
    [...section.querySelectorAll('.data-table tbody tr')].map((row) =>
      [...row.querySelectorAll('td')].map((cell) => cell.textContent),
    );

  it('states pairs that match as such, and a sample without any as no match among its pairs', () => {
    const u = {
      ...sample,
      cohorts: [
        { os: 'windows', sampleSize: 48210, simpson: 2.1e-5, shareUnique: 0.79 },
        { os: 'linux', sampleSize: 40, simpson: 0.8116, shareUnique: 0.1 },
        { os: 'chromeos', sampleSize: 12, simpson: 0, shareUnique: 1 },
      ],
    } as const;
    expect(cells(uniquenessSection(i18n('en'), u, share)).map((row) => row[2])).toEqual([
      '1 in 47,619 pairs',
      '1 in 1.23 pairs',
      'No match among 66 pairs',
    ]);
    expect(cells(uniquenessSection(i18n('ko'), u, share)).map((row) => row[2])).toEqual([
      '47,619쌍 중 1쌍',
      '1.23쌍 중 1쌍',
      '66쌍 중 같은 쌍 없음',
    ]);
  });

  describe('west of UTC', () => {
    const zone = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = 'America/Los_Angeles';
    });
    afterAll(() => {
      if (zone === undefined) Reflect.deleteProperty(process.env, 'TZ');
      else process.env.TZ = zone;
    });

    it('shows the counting window on the days the report names', () => {
      // The zone took effect: midnight UTC on the 1st is still the 31st here.
      expect(new Date('2026-11-01T00:00:00Z').getDate()).toBe(31);
      const window = { from: '2026-11-01', to: '2026-11-30', days: 30 };
      const section = uniquenessSection(i18n('en'), { ...sample, window }, share);
      expect(section.querySelector('.sample-size')?.textContent).toContain(
        'Nov 1, 2026 to Nov 30, 2026',
      );
    });
  });
});

describe('research summary', () => {
  const run = (hash: string | null) => ({
    bins: null,
    hash,
    sampleRate: 48_000,
    fftSize: 2048,
    baseLatency: null,
    initialState: 'running',
    finalState: 'closed',
    firstFrameMs: hash ? 40 : null,
    timedOut: hash === null,
  });
  const say = (...hashes: (string | null)[]) => agreement(i18n('en'), hashes.map(run));

  it('compares only the runs that produced a value', () => {
    expect(say('a', 'a', 'a')).toBe('All runs produced the same value.');
    expect(say('a', 'b', 'a')).toMatch(/^The runs disagree\./);
    expect(say(null, null, null)).toBe(
      'No run produced a value within 1 s, so there is nothing to compare.',
    );
    expect(say('a', null, null)).toBe(
      'Only one of the 3 runs produced a value within 1 s, so there is nothing to compare it with.',
    );
    expect(say('a', null, 'a')).toBe(
      '2 of the 3 runs produced a value within 1 s. Those values are the same.',
    );
    expect(say('a', 'b', null)).toMatch(/^2 of the 3 runs produced a value within 1 s\. The runs/);
  });

  it('shows the summary under the runs', () => {
    const { textContent } = researchResults(i18n('en'), [null, null, null].map(run));
    expect(textContent).toContain('No run produced a value within 1 s');
    expect(textContent).not.toContain('All runs produced the same value.');
  });
});
