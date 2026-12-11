// @vitest-environment jsdom
import axe from 'axe-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type App, startApp } from '../src/app.js';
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
import type { VisitChannel, VisitNews } from '../src/visits.js';

// The page in live mode: it opens a session, reads the visitor's browser with the SDK (here a
// hook that the test drives) and polls the report. test/browser runs all of it for real.

const SESSION: PageSession = {
  sid: 's_8f2c41d0a7e94b1c',
  nonce: 'n_3b7e19c25d4f8a60',
  replaced: [],
};
const reportOf = (options: Parameters<typeof generateReport>[1] = {}): VisitorReport => ({
  ...generateReport('windows-chrome', options),
  sessionId: SESSION.sid,
});
const NETWORK = reportOf({ layers: ['network'] });
const BROWSER = reportOf({ layers: ['network', 'browser'] });
const COMPLETE = reportOf();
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
    /** Of every run, the last one's included. */
    signals: [] as AbortSignal[],
    sessions: [] as PageSession[],
    tell: (_state: Partial<Collection>) => {},
    end: () => {},
    hook: ((session, { signal, onChange }) => {
      control.signal = signal;
      control.signals.push(signal);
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
      count: 1,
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
/** Opens a text of what was sent, which is built then. */
const readSent = async (index = 0) => {
  const details = document.querySelectorAll<HTMLDetailsElement>('#sent details')[index];
  if (details) details.open = true;
  await until(() => expect(details?.querySelector('pre')?.textContent).not.toBe(''));
  return details as HTMLDetailsElement;
};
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
    await readSent();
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

  it('builds a text only when it is opened', async () => {
    await shown(SENT, COMPLETE);
    expect(text('#sent pre')).toBe('');
    const details = await readSent();
    // Not in an element inside the `pre`, which takes Firefox seconds to lay out.
    expect(details.querySelector('pre')?.firstElementChild).toBeNull();
    expect(details.querySelector('pre')?.getAttribute('translate')).toBe('no');
  });

  it('leaves a text alone that is being read, whatever is sent and answered', async () => {
    const control = collection();
    const { fetch } = server();
    open(live(fetch, { collect: control.hook }));
    await until(() => expect(control.sessions).toHaveLength(1));
    const [message] = SENT.sent;
    if (!message) throw new Error('no message');
    control.tell({ sent: [{ ...message, answer: 'pending' }] });
    const details = await readSent();
    const pre = details.querySelector('pre') as HTMLElement;
    const node = pre.firstChild;
    pre.focus();
    control.tell({ phase: 'waiting', retryAt: '2026-12-02T10:00:30.000Z' });
    control.tell({ sent: [message, { ...message, id: 'y', kind: 'plan' }] });
    control.tell({ phase: 'sent', retryAt: null });
    expect(text('.sent-status')).toContain('The server confirmed');
    expect(document.querySelectorAll('#sent li')).toHaveLength(2);
    expect(text('#sent summary')).toContain('the server took it');
    expect(details.isConnected && details.open).toBe(true);
    expect(document.activeElement).toBe(pre);
    expect(pre.firstChild).toBe(node);
    // A retry sends another text under the same id.
    control.tell({ sent: [{ ...message, json: '{"attempt":2}' }] });
    expect(JSON.parse(pre.textContent ?? '')).toEqual({ attempt: 2 });
    expect(document.querySelectorAll('#sent li')).toHaveLength(1);
    app?.setLocale('ko');
    expect(text('#sent summary')).toContain('서버가 받음');
    expect(details.isConnected && details.open).toBe(true);
  });

  it.each([
    [
      'en',
      'loads tells the server that answer',
      'Test connections the server asked for (your browser lists 79)',
    ],
    [
      'ko',
      '서버는 그 요청을 보고 답을 알게 됩니다',
      '서버가 요청한 시험 연결 (브라우저가 알려 준 것 79개)',
    ],
  ] as const)('says what the test connections tell (%s)', async (locale, said, listed) => {
    const probes = {
      id: 'probes',
      kind: 'probes',
      json: '{"cssProbeUrls":["https://api.example/cp/n/1/h/7"]}',
      bytes: 51,
      count: 79,
      answer: null,
    } as const;
    await shown({ ...SENT, sent: [probes, ...SENT.sent] }, COMPLETE, locale);
    expect(text('#sent')).toContain(said);
    expect(text('#sent summary')).toBe(listed);
    await readSent();
    expect(text('#sent pre')).toContain('/h/7');
  });

  it('shows markup in a value as text', async () => {
    const value = '<img src=x onerror=alert(1)>';
    const sent = SENT.sent.map((message) => ({ ...message, json: JSON.stringify({ value }) }));
    await shown({ ...SENT, sent });
    await readSent();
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
      if (document.querySelector('#sent details')) await readSent();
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
      expect(text(`#${id} .not-ready`)).toContain('This part did not arrive.');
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
    let report = NETWORK;
    const { fetch } = server({ 'GET /v1/report': () => json(report) });
    const { ready } = open(live(fetch, { collect: control.hook, pollIntervalMs: 2 }));
    await until(() => expect(control.sessions).toHaveLength(1));
    control.tell({ ...SENT, phase: 'collecting' });
    // The analysis of what was sent is there already, and the run has not ended yet.
    report = COMPLETE;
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

describe('the session that the page collects for', () => {
  const OTHER: PageSession = { sid: 's_other', nonce: 'n_other', replaced: [] };
  const named = (sid: string, report = NETWORK): VisitorReport => ({ ...report, sessionId: sid });

  /** A server whose `POST /session` gives `sessions` in turn, and whose cookie names `cookie`. */
  function strayed(sessions: PageSession[], cookie: { sid: string }) {
    const control = collection();
    const left = [...sessions];
    const { fetch, requests } = server({
      'POST /session': () => json(left.shift() ?? sessions.at(-1)),
      'GET /v1/report': () => json(named(cookie.sid)),
    });
    return { control, fetch, requests };
  }

  it('is the one that the reports name, when the cookie comes to name another', async () => {
    // Two tabs opened a session each at once, and the other tab's cookie came last.
    const cookie = { sid: SESSION.sid };
    const { control, fetch, requests } = strayed([SESSION, OTHER], cookie);
    open(live(fetch, { collect: control.hook, maxWaitMs: 5000 }));
    await until(() => expect(control.sessions).toEqual([SESSION]));
    const first = control.tell;
    first({ sent: SENT.sent });
    cookie.sid = OTHER.sid;
    control.end(); // polls at once
    await until(() => expect(control.sessions).toEqual([SESSION, OTHER]));
    // The first run ended for good: it sends nothing more, not even a retry.
    expect(control.signals.map(({ aborted }) => aborted)).toEqual([true, false]);
    expect(requests.filter((request) => request === 'POST /session')).toHaveLength(2);
    expect(text('.sent-status')).toContain('Your browser is being read');
    // What it sent was sent all the same.
    control.tell({ sent: [{ ...SENT.sent[0], id: 'y' } as (typeof SENT.sent)[0]] });
    expect(app?.state().collection.sent.map(({ id }) => id)).toEqual(['x', 'y']);
    first({ phase: 'stopped', sent: SENT.sent.map((sent) => ({ ...sent, answer: 'accepted' })) });
    expect(app?.state().collection.sent.map(({ id }) => id)).toEqual(['x', 'y']);
    expect(text('.sent-status')).toContain('Your browser is being read');
  });

  it('is entered without saying that the page has stopped', async () => {
    const control = collection();
    const cookie = { sid: SESSION.sid };
    let answer: ((response: Response) => void) | null = null;
    let opened = 0;
    const { fetch } = server({
      'POST /session': () => {
        opened += 1;
        return opened === 1 ? json(SESSION) : new Promise((resolve) => (answer = resolve));
      },
      'GET /v1/report': () => json(named(cookie.sid)),
    });
    open(live(fetch, { collect: control.hook, maxWaitMs: 5000 }));
    await until(() => expect(control.sessions).toHaveLength(1));
    cookie.sid = OTHER.sid;
    control.end();
    await until(() => expect(answer).not.toBeNull());
    expect(control.signal?.aborted).toBe(true);
    expect(text('.sent-status')).toContain('Your browser is being read');
    // Unless it has: the visitor asks for the deletion just then.
    deleteResults();
    (answer as unknown as (response: Response) => void)(json(OTHER));
    await until(() => expect(text('.sent-status')).toContain('This page has stopped'));
    expect(control.sessions).toHaveLength(1);
  });

  it('is never the one that a report does not name', async () => {
    const { control, fetch } = strayed([SESSION, OTHER], { sid: OTHER.sid });
    open(live(fetch, { collect: control.hook, maxWaitMs: 5000 }));
    await until(() => expect(control.sessions).toEqual([OTHER]));
  });

  it('is none when no session of the page is ever named', async () => {
    const { control, fetch } = strayed([SESSION], { sid: OTHER.sid });
    const { ready, state } = open(live(fetch, { collect: control.hook, maxWaitMs: 30 }));
    await ready;
    expect(control.sessions).toEqual([]);
    expect(state().phase).toBe('partial');
    expect(text('.sent-status')).toContain('could not be read or sent');
  });

  it('does not change for ever', async () => {
    vi.useFakeTimers();
    const cookie = { sid: SESSION.sid };
    let opened = 0;
    const control = collection();
    const { fetch } = server({
      'POST /session': () => {
        opened += 1;
        cookie.sid = `s_${opened}`;
        return json({ ...SESSION, sid: cookie.sid });
      },
      // The cookie changes after every report.
      'GET /v1/report': () => {
        const report = json(named(cookie.sid));
        if (control.sessions.length === opened) cookie.sid = 's_again';
        return report;
      },
    });
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(control.sessions).toHaveLength(3);
    expect(control.signals.every(({ aborted }) => aborted)).toBe(true);
    expect(state().phase).toBe('partial');
    expect(text('.sent-status')).toContain('could not be read or sent');
  });

  it('is not entered again once a deletion was asked for', async () => {
    const cookie = { sid: SESSION.sid };
    const control = collection();
    const { fetch, requests } = server({
      'GET /v1/report': () => json(named(cookie.sid)),
      'DELETE /v1/report': () => new Promise(() => {}),
    });
    open(live(fetch, { collect: control.hook, maxWaitMs: 5000 }));
    await until(() => expect(control.sessions).toHaveLength(1));
    deleteResults();
    cookie.sid = OTHER.sid;
    const before = requests.length;
    await until(() => expect(requests.slice(before)).toContain('GET /v1/report'));
    await turn();
    expect(requests.filter((request) => request === 'POST /session')).toHaveLength(1);
    expect(control.sessions).toHaveLength(1);
    expect(text('.sent-status')).toContain('This page has stopped');
  });

  describe('is opened by one tab at a time', () => {
    /** The Web Locks of a browser, as its tabs share them. */
    function locks() {
      let last: Promise<unknown> = Promise.resolve();
      const request = (
        _name: string,
        { signal }: { signal: AbortSignal },
        work: () => Promise<void>,
      ) => {
        const turn = last;
        const granted = Promise.race([
          turn,
          new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
        ]).then(work);
        last = Promise.allSettled([turn, granted]);
        return granted;
      };
      Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
    }
    afterEach(() => {
      Reflect.deleteProperty(navigator, 'locks');
    });

    const twoTabs = (answers: ((response: Response) => void)[]) => {
      const { fetch, requests } = server({
        'POST /session': () => new Promise((resolve) => answers.push(resolve)),
      });
      const tabs = [live(fetch), live(fetch)];
      const loads = tabs.map((tab) =>
        tab.loadReport(() => {}, new AbortController().signal).catch(() => undefined),
      );
      return { requests, loads };
    };
    const asked = (requests: string[]) => requests.filter((r) => r === 'POST /session').length;

    it('so that the second finds the cookie of the first', async () => {
      locks();
      const answers: ((response: Response) => void)[] = [];
      const { requests, loads } = twoTabs(answers);
      await turn();
      expect(asked(requests)).toBe(1);
      answers[0]?.(json(SESSION));
      await until(() => expect(asked(requests)).toBe(2));
      answers[1]?.(json(SESSION));
      await Promise.all(loads);
      expect(asked(requests)).toBe(2);
    });

    it('also after the first failed', async () => {
      locks();
      const answers: ((response: Response) => void)[] = [];
      const { requests, loads } = twoTabs(answers);
      await turn();
      answers[0]?.(json({}, 500));
      await until(() => expect(asked(requests)).toBe(2));
      answers[1]?.(json(SESSION));
      await Promise.all(loads);
      expect(asked(requests)).toBe(2);
    });

    it('but not for ever, when one hangs', async () => {
      vi.useFakeTimers();
      locks();
      const { requests } = twoTabs([]);
      await vi.advanceTimersByTimeAsync(9000);
      expect(asked(requests)).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(asked(requests)).toBe(2);
    });

    it('where the browser has locks', async () => {
      const { requests } = twoTabs([]);
      await turn();
      expect(asked(requests)).toBe(2);
    });
  });
});

describe('an analysis from before this page sent its values', () => {
  const verdictsOf = (outcome: 'not-detected' | 'suspected') => {
    const verdict = { outcome, confidence: null, labels: [], evidence: [] } as const;
    return { bot: verdict, spoofing: verdict, privacy: verdict };
  };
  const OLD: VisitorReport = { ...TOO_FEW, verdicts: verdictsOf('not-detected') };
  const NEW: VisitorReport = { ...COMPLETE, verdicts: verdictsOf('suspected') };

  function page(report: VisitorReport) {
    vi.useFakeTimers();
    const control = collection();
    const at = { report };
    const { fetch, requests } = server({ 'GET /v1/report': () => json(at.report) });
    const options = { collect: control.hook, pollIntervalMs: 400, maxWaitMs: 15_000 };
    const { state } = open(live(fetch, options));
    const polls = () => requests.filter((request) => request === 'GET /v1/report').length;
    return { control, at, state, polls };
  }
  const waits = () => {
    expect(text('.status-line')).toContain('Still working on:');
    expect(text('.status-line')).toMatch(/working on:.*Verdicts, Uniqueness, and Fingerprints/);
    expect(document.querySelector('#verdicts .verdict')).toBeNull();
    expect(text('#uniqueness')).not.toContain('Not enough contributions');
    expect(text('#uniqueness')).not.toContain('Nothing to compare');
  };

  it('is neither shown nor taken for the last word', async () => {
    const { control, at, state } = page({ ...OLD, browser: null });
    await vi.advanceTimersByTimeAsync(3000);
    waits();
    control.tell(SENT);
    control.end();
    // The browser's values are in the results, and the analysis is the one from before.
    at.report = OLD;
    await vi.advanceTimersByTimeAsync(2000);
    expect(state().phase).toBe('loading');
    waits();
    at.report = NEW;
    await vi.advanceTimersByTimeAsync(500);
    expect(state().phase).toBe('done');
    expect(text('#verdicts')).toContain('Suspected');
    expect(text('.hero-figure')).not.toBe('');
  });

  it('is shown without a word of doubt when no other comes in time', async () => {
    const { control, state, polls } = page(OLD);
    await vi.advanceTimersByTimeAsync(3000);
    control.tell(SENT);
    control.end();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(state().phase).toBe('loading');
    waits();
    await vi.advanceTimersByTimeAsync(2000);
    expect(state().phase).toBe('done');
    expect(text('.status-line')).toBe('All results are in.');
    expect(text('#verdicts')).toContain('Not detected');
    expect(text('#uniqueness')).toContain('Not enough contributions yet');
    const before = polls();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(polls()).toBe(before);
  });

  it('is the one of a poll that was under way when the values went out', async () => {
    vi.useFakeTimers();
    const control = collection();
    const answers: ((response: Response) => void)[] = [];
    const { fetch } = server({
      'GET /v1/report': () => new Promise((resolve) => answers.push(resolve)),
    });
    const options = { collect: control.hook, pollIntervalMs: 400, maxWaitMs: 15_000 };
    const { state } = open(live(fetch, options));
    await vi.advanceTimersByTimeAsync(10);
    answers[0]?.(json(NETWORK));
    await vi.advanceTimersByTimeAsync(2100);
    expect(answers).toHaveLength(2);
    control.tell(SENT);
    control.end();
    // It answers with what there was before: an analysis of the connection alone.
    answers[1]?.(json(OLD));
    await vi.advanceTimersByTimeAsync(500);
    expect(state().phase).toBe('loading');
    waits();
    answers[2]?.(json(OLD));
    await vi.advanceTimersByTimeAsync(500);
    expect(state().phase).toBe('loading');
    answers[3]?.(json(NEW));
    await vi.advanceTimersByTimeAsync(10);
    expect(state().phase).toBe('done');
  });

  it.each([
    ['a short record', { phase: 'known', sent: [{ ...SENT.sent[0], count: 0 }] }],
    ['nothing', { phase: 'declined' }],
    [
      'what the server refused',
      { phase: 'refused', sent: [{ ...SENT.sent[0], answer: 'refused' }] },
    ],
  ] as [string, Partial<Collection>][])('stands when the page sent %s', async (_name, sent) => {
    const { control, state } = page(OLD);
    await vi.advanceTimersByTimeAsync(3000);
    control.tell(sent);
    control.end();
    await vi.advanceTimersByTimeAsync(500);
    expect(state().phase).toBe('done');
    expect(text('#verdicts')).toContain('Not detected');
  });

  it('is shown when the server cannot be reached any more', async () => {
    vi.useFakeTimers();
    const control = collection();
    let reachable = true;
    const { fetch } = server({
      'GET /v1/report': () =>
        reachable ? json(OLD) : Promise.reject(new TypeError('Failed to fetch')),
    });
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(3000);
    control.tell(SENT);
    reachable = false;
    control.end();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state().phase).toBe('error');
    expect(text('#verdicts')).toContain('Not detected');
    expect(text('.status-line')).toBe(
      'The server could not be reached. Check your connection, then reload the page to try again.',
    );
  });
});

describe('polls that fail while the browser is being read', () => {
  it('wait out a 429, but not beyond the time that the results have', async () => {
    vi.useFakeTimers();
    const control = collection();
    let polls = 0;
    const { fetch } = server({
      'GET /v1/report': () => {
        polls += 1;
        return polls === 1 ? json(NETWORK) : json({}, 429, { 'retry-after': '60' });
      },
    });
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(3000);
    expect(polls).toBe(2);
    expect(state().phase).toBe('loading');
    control.tell(SENT);
    control.end();
    await vi.advanceTimersByTimeAsync(100);
    // The server takes no poll within the 15 seconds that there are now.
    expect(polls).toBe(2);
    expect(state().phase).toBe('error');
    expect(text('.status-line')).toBe(
      'Some results did not arrive: Browser, Verdicts, Uniqueness, and Fingerprints. The server is busy. Reload the page in 60 seconds to try again.',
    );
    expect(text('#verdicts .not-ready')).toBe(
      'This part did not arrive. Reload the page later to see it.',
    );
  });

  it('go on when the 429 is over in time, not before', async () => {
    vi.useFakeTimers();
    const control = collection();
    const at: number[] = [];
    const { fetch } = server({
      'GET /v1/report': () => {
        at.push(Date.now());
        if (at.length === 1) return json(NETWORK);
        return at.length === 2 ? json({}, 429, { 'retry-after': '10' }) : json(COMPLETE);
      },
    });
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(3000);
    control.tell(SENT);
    control.end();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(state().phase).toBe('done');
    expect((at[2] ?? 0) - (at[1] ?? 0)).toBeGreaterThanOrEqual(10_000);
  });

  it.each([
    [
      'cannot be reached',
      () => Promise.reject(new TypeError('Failed to fetch')),
      'The server could not be reached.',
    ],
    ['fails', () => json({}, 500), 'The server answered with an error.'],
  ])('name a server that %s, and claim nothing of what it has', async (_name, answer, said) => {
    vi.useFakeTimers();
    const control = collection();
    let polls = 0;
    const { fetch } = server({
      'GET /v1/report': () => {
        polls += 1;
        return polls === 1 ? json(BROWSER) : answer();
      },
    });
    const { state } = open(live(fetch, { collect: control.hook, maxWaitMs: 15_000 }));
    await vi.advanceTimersByTimeAsync(3000);
    control.tell(SENT);
    control.end();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state().phase).toBe('error');
    expect(text('.status-line')).toContain(said);
    expect(text('.status-line')).toContain('Some results did not arrive: Verdicts,');
    expect(document.body.textContent).not.toContain('Not analysed yet');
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
      let listener: (news: VisitNews) => void = () => {};
      const visits = {
        tell: vi.fn<(news: VisitNews) => void>(),
        listen: (heard: (news: VisitNews) => void) => {
          listener = heard;
          return vi.fn();
        },
      };
      const told = () => visits.tell.mock.calls.map(([news]) => news);
      return { visits, told, hear: (news: VisitNews) => listener(news) };
    }

    it('tells the others to stop at once, and of the deletion only when it was made', async () => {
      const { visits, told } = channel();
      let works = false;
      const { control } = await reading(
        { 'DELETE /v1/report': () => json(NOTHING_STORED, works ? 200 : 500) },
        { visits },
      );
      // A tab that waits for this one's run takes over when it ends, unless it has heard.
      control.signal?.addEventListener('abort', () => expect(told()).toEqual(['stop']));
      byId('trust-delete').click();
      expect(told()).toEqual([]);
      byId('trust-delete-confirm').click();
      expect(told()).toEqual(['stop']);
      await until(() => expect(text('.trust .status')).toContain('no confirmation'));
      expect(told()).toEqual(['stop']);
      works = true;
      deleteResults();
      await until(() => expect(told()).toEqual(['stop', 'stop', 'deleted']));
    });

    it('stops for good in a tab that hears of it, whatever comes of the deletion', async () => {
      const { visits, told, hear } = channel();
      const { control, requests } = await reading({}, { visits });
      hear('stop');
      expect(control.signal?.aborted).toBe(true);
      expect(text('.sent-status')).toContain('This page has stopped');
      expect(text('.trust .status')).toBe(
        'You asked in another tab to delete this visit, so this page has stopped: it sends nothing more about your browser.',
      );
      // The visit may still be there: it can be seen and deleted here as well.
      expect(app?.state().trust.ended).toBeNull();
      const before = requests.length;
      await until(() => expect(requests.length).toBeGreaterThan(before));
      deleteResults();
      await until(() => expect(app?.state().trust.ended).toBe('gone'));
      expect(told()).toEqual(['stop', 'deleted']);
    });

    it('says so in a tab that has sent everything already, too', async () => {
      const { visits, hear } = channel();
      const { control } = await reading({}, { visits });
      control.tell(SENT);
      control.end();
      hear('stop');
      expect(text('.trust .status')).toContain('it sends nothing more about your browser');
    });

    it('ends the visit in a tab that hears of it, which claims no deletion of its own', async () => {
      const { visits, told, hear } = channel();
      const { control, requests } = await reading({}, { visits });
      hear('stop');
      hear('deleted');
      expect(control.signal?.aborted).toBe(true);
      expect(app?.state().trust.ended).toBe('unreached');
      expect(text('#trust-ended')).toContain('It may have been deleted');
      const before = requests.length;
      await turn(60);
      expect(requests).toHaveLength(before);
      expect(told()).toEqual([]);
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
