// @vitest-environment jsdom
import axe from 'axe-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type App, startApp, type VisitChannel } from '../src/app.js';
import { readConfig } from '../src/config.js';
import type {
  CollectHook,
  Collection,
  CollectionPhase,
  PageSession,
} from '../src/data/collection.js';
import { LiveDataSource } from '../src/data/live-source.js';
import type { VisitorReport } from '../src/data/model.js';
import { i18n, type Locale } from '../src/i18n/index.js';
import { generateReport, NOTHING_STORED } from '../src/mock/generate.js';

// The page in live mode: it opens a session, reads the visitor's browser with the SDK (here a
// hook that the test drives) and polls the report. test/browser runs all of it for real.

const SESSION: PageSession = {
  sid: 's_8f2c41d0a7e94b1c',
  nonce: 'n_3b7e19c25d4f8a60',
  replaced: [],
};
const NETWORK = generateReport('windows-chrome', { layers: ['network'] });
const BROWSER = generateReport('windows-chrome', { layers: ['network', 'browser'] });
const COMPLETE = generateReport('windows-chrome');
const TOO_FEW: VisitorReport = { ...COMPLETE, uniqueness: null };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

type Answer = () => Response | Promise<Response>;

/** A server: one answer per request, or a function that gives it. Lists the requests it saw. */
function server(answers: Readonly<Record<string, Response | Answer>> = {}) {
  const requests: string[] = [];
  const all: Record<string, Response | Answer> = {
    'POST /session': () => json(SESSION),
    'GET /v1/report': () => json(NETWORK),
    'DELETE /v1/report': () => json(NOTHING_STORED),
    ...answers,
  };
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(url).replace(/^\/api/, '')}`;
    requests.push(key);
    const answer = all[key];
    if (!answer) return json({}, 404);
    return typeof answer === 'function' ? answer() : answer.clone();
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

/** A collection that the test drives. */
function collection() {
  const control = {
    signal: null as AbortSignal | null,
    sessions: [] as PageSession[],
    tell: (_state: Partial<Collection>) => {},
    end: () => {},
    hook: ((session, { signal, onChange }) => {
      control.signal = signal;
      control.sessions.push(session);
      let state: Collection = { phase: 'collecting', retryAt: null, sent: [] };
      control.tell = (patch) => {
        state = { ...state, ...patch };
        onChange(state);
      };
      control.tell({});
      return new Promise<void>((resolve) => {
        control.end = resolve;
      });
    }) as CollectHook,
  };
  return control;
}

const SENT = {
  phase: 'sent',
  sent: [
    {
      id: 'x',
      kind: 'payload',
      json: '{"payloadId":"x","signals":[{"id":"env.navigator","raw":{"userAgent":"mine"}}]}',
      bytes: 78,
      measurements: 1,
      answer: 'accepted',
    },
  ],
} satisfies Partial<Collection>;

let app: App | undefined;

afterEach(() => {
  app?.destroy();
  app = undefined;
  vi.useRealTimers();
  Reflect.deleteProperty(globalThis, 'AudioContext');
  document.body.innerHTML = '';
});

function open(
  source: LiveDataSource,
  { locale = 'en', visits }: { readonly locale?: Locale; readonly visits?: VisitChannel } = {},
) {
  document.body.innerHTML = '<div id="app"></div>';
  const root = document.getElementById('app') as HTMLElement;
  app = startApp(root, readConfig({ NUNCHI_DEMO_API_BASE: '/api' }), {
    location: {
      origin: 'https://demo.example',
      pathname: '/',
      search: `?lang=${locale}`,
      host: 'demo.example',
    },
    languages: ['en-US'],
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
    createSource: () => source,
    ...(visits ? { visits } : {}),
  });
  return app;
}

type Options = ConstructorParameters<typeof LiveDataSource>[0];
const live = (fetch: typeof globalThis.fetch, options: Partial<Options> = {}) =>
  new LiveDataSource({ apiBase: '/api', fetch, pollIntervalMs: 2, maxWaitMs: 60, ...options });

const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });
const turn = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (selector: string) => document.querySelector(selector)?.textContent ?? '';
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const deleteResults = () => {
  byId('trust-delete').click();
  byId('trust-delete-confirm').click();
};

describe('reading the browser in live mode', () => {
  it('starts once a report has shown that the visitor can see the visit', async () => {
    const control = collection();
    let answer: (response: Response) => void = () => {};
    const { fetch, requests } = server({
      'GET /v1/report': () => new Promise((resolve) => (answer = resolve)),
    });
    open(live(fetch, { collect: control.hook }));
    await until(() => expect(requests).toEqual(['POST /session', 'GET /v1/report']));
    await turn();
    expect(control.sessions).toEqual([]);
    expect(text('.sent-status')).toBe('Nothing has been sent yet.');
    answer(json(NETWORK));
    await until(() => expect(control.sessions).toEqual([SESSION]));
    expect(text('.sent-status')).toContain('Your browser is being read');
  });

  it('never starts when the browser keeps no session cookie', async () => {
    // The visit is on the server for its hour, but no later request finds it: the visitor could
    // neither see nor delete what the page would send.
    const control = collection();
    const { fetch } = server({ 'GET /v1/report': () => json({}, 404) });
    await open(live(fetch, { collect: control.hook })).ready;
    expect(control.sessions).toEqual([]);
    expect(text('.status-line')).toContain('could not be loaded');
  });

  it('is skipped, and said to have failed, when the session answer is not one', async () => {
    const control = collection();
    const { fetch } = server({ 'POST /session': () => json({}) });
    await open(live(fetch, { collect: control.hook })).ready;
    expect(control.sessions).toEqual([]);
    expect(text('.sent-status')).toContain('could not be read or sent');
  });

  it('gives the results their time from its end on, however long it takes', async () => {
    vi.useFakeTimers();
    const control = collection();
    let report = NETWORK;
    const { fetch } = server({ 'GET /v1/report': () => json(report) });
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(state().phase).toBe('loading');
    control.tell(SENT);
    control.end();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state().phase).toBe('loading');
    report = COMPLETE;
    await vi.advanceTimersByTimeAsync(100);
    expect(state().phase).toBe('done');
  });

  it('stops waiting some time after its end', async () => {
    vi.useFakeTimers();
    const control = collection();
    const { fetch } = server();
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(5000);
    control.end();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(state().phase).toBe('partial');
  });

  it('is not waited for for ever', async () => {
    vi.useFakeTimers();
    const control = collection();
    const { fetch, requests } = server({ 'GET /v1/report': () => json(COMPLETE) });
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    // Another tab has the lock and never ends.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(state().phase).toBe('done');
    const polls = requests.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(polls);
  });

  it('outlasts a server that is busy meanwhile', async () => {
    vi.useFakeTimers();
    const control = collection();
    let polls = 0;
    const { fetch } = server({
      'GET /v1/report': () => {
        polls += 1;
        return polls > 1 && polls < 30 ? json({}, 429, { 'retry-after': '1' }) : json(COMPLETE);
      },
    });
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(polls).toBeGreaterThan(10);
    expect(state().phase).toBe('loading');
    control.end();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(state().phase).toBe('done');
  });

  it('asks for the report seldom meanwhile, as little of it changes', async () => {
    vi.useFakeTimers();
    const control = collection();
    const { fetch, requests } = server();
    open(live(fetch, { collect: control.hook, pollIntervalMs: 400, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(control.sessions).toHaveLength(1);
    const before = requests.length;
    await vi.advanceTimersByTimeAsync(60_000);
    const polls = requests.length - before;
    // The server allows 120 a minute, for every tab of the visit together.
    expect(polls).toBeGreaterThan(20);
    expect(polls).toBeLessThanOrEqual(31);
  });

  it('does not lose the results to one poll that fails on the way', async () => {
    const control = collection();
    const answers = [json(NETWORK), json({}, 502), json(COMPLETE)];
    const { fetch } = server({ 'GET /v1/report': () => answers.shift() ?? json(COMPLETE) });
    const { ready, state } = open(live(fetch, { collect: control.hook, maxWaitMs: 5000 }));
    await until(() => expect(control.sessions).toHaveLength(1));
    control.end();
    await ready;
    expect(state().phase).toBe('done');
  });
});

describe('what the page shows of it', () => {
  async function shown(
    state: Partial<Collection>,
    report: VisitorReport = NETWORK,
    locale: Locale = 'en',
  ) {
    const control = collection();
    const { fetch } = server({ 'GET /v1/report': () => json(report) });
    const started = open(live(fetch, { collect: control.hook, maxWaitMs: 5 }), { locale });
    await until(() => expect(control.sessions).toHaveLength(1));
    control.tell(state);
    control.end();
    await started.ready;
    return control;
  }

  it('lists what was sent, word for word', async () => {
    await shown(SENT, COMPLETE);
    expect(text('.sent-status')).toBe('The server confirmed that it got your browser’s values.');
    expect(text('#sent summary')).toBe(
      'The values of your browser: 1 measurement (0.1 KB) · the server took it',
    );
    expect(JSON.parse(text('#sent pre'))).toEqual(JSON.parse(SENT.sent[0]?.json ?? ''));
    expect(text('.status-line')).toBe('All results are in.');
  });

  it('reads the status out only when it says something else', async () => {
    const control = await shown(SENT, COMPLETE);
    const line = document.querySelector('.status-line');
    deleteResults();
    await until(() => expect(byId('trust-ended')).not.toBeNull());
    control.tell({ phase: 'unconfirmed' });
    expect(text('.status-line')).toBe('All results are in.');
    expect(document.querySelector('.status-line')).toBe(line);
  });

  it('shows markup in a value as text', async () => {
    const value = '<img src=x onerror=alert(1)>';
    const sent = SENT.sent.map((message) => ({ ...message, json: JSON.stringify({ value }) }));
    await shown({ ...SENT, sent });
    expect(document.querySelector('#sent img')).toBeNull();
    expect(text('#sent pre')).toContain(value);
  });

  it.each(['declined', 'unconfirmed', 'refused', 'failed'] as const)(
    'says in the browser section why its values are missing: %s',
    async (phase) => {
      await shown({ phase });
      const said = i18n('en').t.sent.status[phase];
      expect(text('.sent-status')).toBe(said);
      expect(text('#browser .not-ready')).toBe(said);
      expect(document.querySelector('.loading')).toBeNull();
      expect(text('.status-line')).toContain('Some results did not arrive: Browser.');
    },
  );

  it.each(['known', 'other-tab'] as const)(
    'has no such reason when the server has the values already: %s',
    async (phase) => {
      await shown({ phase }, COMPLETE);
      expect(text('.sent-status')).toBe(i18n('en').t.sent.status[phase]);
      expect(text('.status-line')).toBe('All results are in.');
      expect(document.querySelector('#browser .not-ready')).toBeNull();
    },
  );

  it('says until when a busy server makes the page wait', async () => {
    const control = collection();
    const { fetch } = server();
    open(live(fetch, { collect: control.hook }));
    await until(() => expect(control.sessions).toHaveLength(1));
    control.tell({ phase: 'waiting', retryAt: '2026-12-02T10:00:30.000Z' });
    const at = i18n('en').f.clock('2026-12-02T10:00:30.000Z');
    expect(text('.status-line')).toBe(
      `The server is busy and asked this page to wait. It tries again at ${at}.`,
    );
    expect(text('.sent-status')).toContain(at);
    control.tell({ phase: 'collecting', retryAt: null });
    expect(text('.status-line')).toContain('Collecting.');
  });

  it.each(['en', 'ko'] as const)('has no accessibility violations (%s)', async (locale) => {
    for (const [state, report] of [
      [SENT, BROWSER],
      [SENT, TOO_FEW],
      [{ phase: 'refused' }, NETWORK],
    ] as const) {
      await shown(state, report, locale);
      for (const details of document.querySelectorAll('details')) details.open = true;
      const results = await axe.run(document, {
        runOnly: {
          type: 'tag',
          values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
        },
        rules: { 'color-contrast': { enabled: false } },
      });
      expect(results.violations.map(({ id }) => id)).toEqual([]);
      app?.destroy();
    }
  });
});

describe('results that are not there', () => {
  async function loaded(report: VisitorReport, locale: Locale = 'en') {
    const { fetch } = server({ 'GET /v1/report': () => json(report) });
    const started = open(live(fetch, { maxWaitMs: 5 }), { locale });
    await started.ready;
    return started;
  }

  it.each([
    ['en', 'Not analysed yet, so this says nothing about your browser either way.'],
    ['ko', '아직 분석하지 않아 어느 쪽으로도 판단할 수 없습니다.'],
  ] as const)('are "not analysed yet", never "nothing found" (%s)', async (locale, said) => {
    await loaded(BROWSER, locale);
    const { t } = i18n(locale);
    for (const id of ['verdicts', 'uniqueness', 'adapters']) {
      expect(text(`#${id} .not-ready`), id).toContain(said);
      expect(text(`#${id}`), id).not.toContain(t.verdicts.noEvidence);
      expect(text(`#${id}`), id).not.toContain(t.uniqueness.tooFew);
      expect(document.querySelector(`#${id} .loading`), id).toBeNull();
    }
    expect(text('.status-line')).toBe(
      t.intro.statusNotAnalysed(
        i18n(locale).f.list([t.layers.verdicts, t.layers.uniqueness, t.layers.adapters]),
      ),
    );
  });

  it('are "could not be loaded" when there is no report at all', async () => {
    const { fetch } = server({ 'GET /v1/report': () => json({}, 500) });
    await open(live(fetch)).ready;
    for (const id of ['network', 'verdicts', 'adapters'])
      expect(text(`#${id} .not-ready`)).toContain('the server has not produced this part');
  });

  it.each([
    ['en', 'Not enough contributions yet'],
    ['ko', '아직 기여가 부족합니다.'],
  ] as const)('have too few browsers to compare with, once analysed (%s)', async (locale, said) => {
    const { state } = await loaded(TOO_FEW, locale);
    // Nothing is to come any more: the page does not go on waiting for the figures.
    expect(state().phase).toBe('done');
    expect(text('.status-line')).toBe(i18n(locale).t.intro.statusDone);
    expect(text('#uniqueness .not-ready')).toContain(said);
    expect(text('#uniqueness')).not.toContain(i18n(locale).t.common.notAnalysed);
    // Nothing that needs the figures is offered.
    for (const id of ['share-save', 'share-copy', 'share-native']) expect(byId(id)).toBeNull();
    expect(document.querySelector('.hero-figure')).toBeNull();
    expect(document.querySelector('#uniqueness')?.getAttribute('aria-busy')).toBeNull();
  });

  it('have nothing to compare when the report lacks the browser itself', async () => {
    await loaded({ ...TOO_FEW, browser: null });
    expect(text('#uniqueness .not-ready')).toContain('Nothing to compare');
  });

  it('stop waiting for the figures alone', async () => {
    const { fetch, requests } = server({ 'GET /v1/report': () => json(TOO_FEW) });
    await open(live(fetch, { maxWaitMs: 60_000 })).ready;
    expect(requests).toEqual(['POST /session', 'GET /v1/report']);
  });

  it('take the figures off the page when a later report has none', async () => {
    const control = collection();
    let report = COMPLETE;
    const { fetch } = server({ 'GET /v1/report': () => json(report) });
    const { ready } = open(live(fetch, { collect: control.hook, pollIntervalMs: 2 }));
    await until(() => expect(byId('share-copy')).not.toBeNull());
    report = TOO_FEW;
    control.end();
    await ready;
    expect(byId('share-copy')).toBeNull();
    expect(text('#uniqueness .not-ready')).toContain('Not enough contributions yet');
  });

  it('do not read as a clean verdict when no rule could be checked', async () => {
    const unknown = { outcome: 'unknown', confidence: null, labels: [], evidence: [] } as const;
    const verdicts = { bot: unknown, spoofing: unknown, privacy: unknown };
    await loaded({ ...COMPLETE, verdicts });
    expect(text('#verdicts')).not.toContain('No rule fired.');
    expect(text('#verdicts')).toContain('None of its rules could be checked');
  });
});

describe('a server that refuses the visit', () => {
  it('waits as long as a busy server asks before it opens the session', async () => {
    const answers = [json({}, 429, { 'retry-after': '2' }), json(SESSION)];
    const { fetch } = server({
      'POST /session': () => answers.shift() ?? json(SESSION),
      'GET /v1/report': () => json(COMPLETE),
    });
    const sleep = vi.fn(async () => {});
    const { ready, state } = open(live(fetch, { sleep, maxWaitMs: 15_000 }));
    await ready;
    expect(sleep).toHaveBeenCalledWith(2000, expect.anything());
    expect(state().phase).toBe('done');
  });

  it.each([429, 503])('says how long a longer wait is (%i)', async (status) => {
    const { fetch } = server({ 'POST /session': () => json({}, status, { 'retry-after': '90' }) });
    await open(live(fetch)).ready;
    expect(text('.status-line')).toBe(
      'The server is busy. Reload the page in 90 seconds to try again.',
    );
  });

  it('says that it cannot be reached', async () => {
    const { fetch } = server({
      'POST /session': () => Promise.reject(new TypeError('Failed to fetch')),
    });
    await open(live(fetch)).ready;
    expect(text('.status-line')).toContain('could not be reached');
  });

  it.each([403, 500])('says that nothing could be loaded (%i)', async (status) => {
    const control = collection();
    const { fetch, requests } = server({ 'POST /session': () => json({}, status) });
    await open(live(fetch, { collect: control.hook })).ready;
    expect(text('.status-line')).toBe(
      'The results could not be loaded. Reload the page to try again.',
    );
    // Nothing was read, and nothing more was asked for.
    expect(control.sessions).toEqual([]);
    expect(requests).toEqual(['POST /session']);
  });

  it('does not wait for an answer for ever', async () => {
    vi.useFakeTimers();
    const fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof globalThis.fetch;
    const failure = live(fetch)
      .setContribution(true)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(31_000);
    // Like a connection that broke: the page does not know what the server did.
    expect(await failure).toMatchObject({ code: 'network' });
  });
});

describe('deleting the visit while the browser is being read', () => {
  async function reading(
    answers: Readonly<Record<string, Response | Answer>> = {},
    options: { visits?: VisitChannel; forget?: () => void } = {},
  ) {
    const control = collection();
    const { fetch, requests } = server(answers);
    const { visits, forget } = options;
    const started = open(
      live(fetch, { collect: control.hook, ...(forget ? { forget } : {}) }),
      visits ? { visits } : {},
    );
    await until(() => expect(control.sessions).toHaveLength(1));
    return { control, requests, app: started };
  }

  it('stops it before the deletion is even sent', async () => {
    const order: string[] = [];
    const { control } = await reading({
      'DELETE /v1/report': () => {
        order.push('deletion sent');
        return json(NOTHING_STORED);
      },
    });
    control.signal?.addEventListener('abort', () => order.push('stopped'));
    deleteResults();
    expect(order).toEqual(['stopped']);
    await until(() => expect(order).toEqual(['stopped', 'deletion sent']));
    expect(text('.sent-status')).toBe(
      'This page has stopped: it sends nothing more about your browser.',
    );
  });

  it('keeps it stopped when the deletion fails, and says so', async () => {
    const { control, app } = await reading({ 'DELETE /v1/report': () => json({}, 503) });
    deleteResults();
    await until(() => expect(text('.trust .status')).toContain('no confirmation'));
    expect(control.signal?.aborted).toBe(true);
    expect(app.state().trust.ended).toBeNull();
    expect(text('.sent-status')).toContain('This page has stopped');
    await app.ready;
    expect(text('#browser .not-ready')).toContain('This page has stopped');
  });

  it('never starts it when the deletion was asked for before the session opened', async () => {
    const control = collection();
    let answer: (response: Response) => void = () => {};
    const { fetch, requests } = server({
      'POST /session': () => new Promise((resolve) => (answer = resolve)),
      // The deletion takes its time: reports still find the visit.
      'DELETE /v1/report': () => new Promise(() => {}),
    });
    open(live(fetch, { collect: control.hook }));
    deleteResults();
    answer(json(SESSION));
    await until(() => expect(requests).toContain('GET /v1/report'));
    await turn();
    expect(control.sessions).toEqual([]);
    expect(text('.sent-status')).toContain('This page has stopped');
  });

  it('stops what may still be sent after an unconfirmed run', async () => {
    const { control } = await reading();
    control.tell({ phase: 'unconfirmed' });
    control.end();
    await until(() => expect(text('.sent-status')).toContain('may send them again'));
    deleteResults();
    expect(control.signal?.aborted).toBe(true);
    expect(text('.sent-status')).toContain('This page has stopped');
  });

  it('does not deny what was sent before', async () => {
    const { control } = await reading();
    control.tell(SENT);
    control.end();
    deleteResults();
    await until(() => expect(byId('trust-ended')).not.toBeNull());
    expect(text('.sent-status')).toBe('The server confirmed that it got your browser’s values.');
    expect(document.querySelectorAll('#sent li')).toHaveLength(1);
  });

  it('stops it when a poll no longer finds the visit', async () => {
    let gone = false;
    const { control } = await reading({
      'GET /v1/report': () => (gone ? json({}, 404) : json(NETWORK)),
    });
    gone = true;
    control.end();
    await until(() => expect(app?.state().trust.ended).toBe('unreached'));
    expect(control.signal?.aborted).toBe(true);
    expect(text('#browser .not-ready')).toBe('This part had not arrived when the visit ended.');
    expect(text('#verdicts .not-ready')).not.toContain('Not analysed yet');
  });

  it('goes on when the visitor contributes, or withdraws again', async () => {
    let contributing = false;
    const { control } = await reading({
      'PUT /v1/report/contribution': () => {
        contributing = !contributing;
        return json({ ...NETWORK.storage, contributing });
      },
    });
    for (const now of [true, false]) {
      byId<HTMLInputElement>('trust-contribute').click();
      await until(() => expect(app?.state().trust.busy).toBe(false));
      expect(app?.state().trust.storage?.contributing).toBe(now);
      expect(control.signal?.aborted).toBe(false);
    }
  });

  it('stops it when opting out finds nothing left of the visit', async () => {
    const { control } = await reading({ 'PUT /v1/report/contribution': () => json({}, 404) });
    const box = byId<HTMLInputElement>('trust-contribute');
    box.checked = true;
    box.click(); // unticks it
    await until(() => expect(app?.state().trust.ended).toBe('unreached'));
    expect(control.signal?.aborted).toBe(true);
  });

  it('forgets the visit in this browser once the server deleted it, not before', async () => {
    const forget = vi.fn();
    let works = false;
    await reading(
      { 'DELETE /v1/report': () => json(NOTHING_STORED, works ? 200 : 500) },
      { forget },
    );
    deleteResults();
    await until(() => expect(text('.trust .status')).toContain('no confirmation'));
    expect(forget).not.toHaveBeenCalled();
    works = true;
    deleteResults();
    await until(() => expect(forget).toHaveBeenCalledOnce());
  });

  describe('in several tabs', () => {
    function channel() {
      let listener: () => void = () => {};
      const visits = {
        deleted: vi.fn(),
        onDeleted: (heard: () => void) => {
          listener = heard;
          return vi.fn();
        },
      };
      return { visits, deletedElsewhere: () => listener() };
    }

    it('tells the others once it is deleted, and not before', async () => {
      const { visits } = channel();
      let works = false;
      await reading(
        { 'DELETE /v1/report': () => json(NOTHING_STORED, works ? 200 : 500) },
        { visits },
      );
      deleteResults();
      await until(() => expect(text('.trust .status')).toContain('no confirmation'));
      expect(visits.deleted).not.toHaveBeenCalled();
      works = true;
      deleteResults();
      await until(() => expect(visits.deleted).toHaveBeenCalledOnce());
    });

    it('stops in a tab that hears of it, which claims no deletion of its own', async () => {
      const { visits, deletedElsewhere } = channel();
      const { control, requests } = await reading({}, { visits });
      deletedElsewhere();
      expect(control.signal?.aborted).toBe(true);
      expect(app?.state().trust.ended).toBe('unreached');
      expect(text('#trust-ended')).toContain('It may have been deleted');
      const before = requests.length;
      await turn(60);
      expect(requests).toHaveLength(before);
      expect(visits.deleted).not.toHaveBeenCalled();
    });
  });
});

describe('a lost opt-in answer (issue 68)', () => {
  it.each([
    ['the connection breaks', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a successful answer cannot be read', () => new Response('{"stored":', { status: 200 })],
  ])('leaves no deletion time that may be wrong: %s', async (_name, answer) => {
    let lost = true;
    const { fetch } = server({
      'GET /v1/report': () => json(COMPLETE),
      'PUT /v1/report/contribution': () =>
        lost
          ? answer()
          : json({
              ...COMPLETE.storage,
              contributing: true,
              retainUntil: '2027-01-01T10:00:00.000Z',
            }),
    });
    await open(live(fetch)).ready;
    expect(text('.trust')).toContain('the server keeps them for at most one hour');
    byId<HTMLInputElement>('trust-contribute').click();
    await until(() => expect(text('.trust .status')).toContain('no confirmation'));
    // The server may keep the results for 30 days: the hour is not mentioned any more.
    expect(document.querySelectorAll('.trust-status')).toHaveLength(0);
    expect(text('.trust .status')).toContain('kept for 30 days');
    // The next answer says how it is.
    lost = false;
    byId<HTMLInputElement>('trust-contribute').click();
    await until(() => expect(text('.trust-status')).toContain('You contribute these results'));
    expect(text('.trust')).not.toContain('no confirmation');
  });
});

describe('research mode', () => {
  /** Audio that cannot start, as in a browser that blocks it; `tries` counts the attempts. */
  function blockedAudio() {
    const tries = { count: 0 };
    class AudioContext {
      constructor() {
        tries.count += 1;
        throw new DOMException('Audio is blocked.', 'NotAllowedError');
      }
      createScriptProcessor() {}
    }
    Object.assign(globalThis, { AudioContext });
    return tries;
  }
  const consent = () => byId<HTMLInputElement>('research-consent').click();
  const alert = () => document.querySelector('#research [role="alert"]');

  async function failedRun() {
    blockedAudio();
    const { fetch, requests } = server({ 'GET /v1/report': () => json(COMPLETE) });
    const started = open(live(fetch));
    await started.ready;
    consent();
    byId('research-run').click();
    await until(() => expect(alert()?.textContent).toContain('Audio is blocked.'));
    return { requests, app: started };
  }

  it('reads a failure out once: the consent box leaves the alert alone (issue 66)', async () => {
    await failedRun();
    const said = alert();
    const section = document.querySelector('#research');
    const removed: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) removed.push(...record.removedNodes, ...record.addedNodes);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    consent();
    consent();
    await turn();
    observer.disconnect();
    expect(alert()).toBe(said);
    expect(document.querySelector('#research')).toBe(section);
    // Not taken out of the page and put back either, alone or with something around it.
    expect(removed.filter((node) => node.contains(said))).toEqual([]);
    expect(byId<HTMLInputElement>('research-consent').checked).toBe(true);
  });

  it('reads a failure out again when it fails again', async () => {
    await failedRun();
    const said = alert();
    byId('research-run').click();
    await until(() => expect(alert()).not.toBeNull());
    await turn();
    expect(alert()).not.toBe(said);
    expect(alert()?.textContent).toContain('Audio is blocked.');
  });

  it('follows the language', async () => {
    const { app } = await failedRun();
    app.setLocale('ko');
    expect(alert()?.textContent).toBe(
      i18n('ko').t.ali.failed('NotAllowedError: Audio is blocked.'),
    );
    expect(document.querySelectorAll('#research')).toHaveLength(1);
    expect(document.querySelectorAll('#research-consent')).toHaveLength(1);
  });

  it('keeps the focus on the consent box', async () => {
    await failedRun();
    byId('research-consent').focus();
    consent();
    expect(document.activeElement?.id).toBe('research-consent');
  });

  it('sends nothing, whatever comes of the run', async () => {
    const beacon = vi.fn();
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const { requests, app } = await failedRun();
    const before = [...requests];
    byId('research-run').click();
    await turn(50);
    expect(requests).toEqual(before);
    expect(beacon).not.toHaveBeenCalled();
    expect(app.state().collection.sent).toEqual([]);
  });

  it('runs nothing without the consent', async () => {
    const tries = blockedAudio();
    const { fetch } = server({ 'GET /v1/report': () => json(COMPLETE) });
    await open(live(fetch)).ready;
    byId('research-run').click();
    await turn();
    expect(tries.count).toBe(0);
  });
});

describe('every phase of the reading', () => {
  const phases: CollectionPhase[] = [
    'idle',
    'collecting',
    'waiting',
    'sent',
    'known',
    'declined',
    'other-tab',
    'unconfirmed',
    'refused',
    'stopped',
    'failed',
    'sample',
  ];
  it.each(['en', 'ko'] as const)('has words of its own (%s)', (locale) => {
    const { status } = i18n(locale).t.sent;
    const said = phases.map((phase) =>
      phase === 'waiting' ? status.waiting('10:00:30') : status[phase],
    );
    expect(new Set(said).size).toBe(phases.length);
    expect(Object.keys(status).sort()).toEqual([...phases].sort());
  });
});
