import {
  type CollectHook,
  type Collection,
  type CollectionPhase,
  NOT_COLLECTED,
  type PageSession,
} from './collection.js';
import {
  hasAnalysis,
  isComplete,
  keepUnchanged,
  type RevisitResult,
  type RevisitTest,
  type StorageState,
  sameAnalysis,
  type VisitorReport,
  withoutAnalysis,
} from './model.js';
import { DataSourceError, type DemoDataSource } from './source.js';

// Client for the demo API (docs/specs/demo-api.md). `POST /session` opens the session and sets the
// server's HttpOnly session cookie; every request sends credentials so the cookie goes along.

export interface LiveSourceOptions {
  /** Base URL of the Nunchi server API, for example `/api` or `https://collect.example/api`. */
  readonly apiBase: string;
  readonly fetch?: typeof fetch;
  readonly pollIntervalMs?: number;
  /** Give up waiting for missing layers after this long and keep the partial report. */
  readonly maxWaitMs?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * Runs the browser-side collection (the SDK) for a session. It starts with a report of that
   * session, which shows the network layer already and proves that the visitor can see the visit
   * and delete it; a later report of another session ends it.
   */
  readonly collect?: CollectHook;
  /** Forgets what this browser keeps about the visit; called once the server deleted it. */
  readonly forget?: () => void;
}

/** Phases in which the page would still send values, now or later, if it were not stopped. */
const OPEN_ENDED: ReadonlySet<CollectionPhase> = new Set([
  'idle',
  'collecting',
  'waiting',
  'unconfirmed',
]);

/** An answer that takes longer is lost: the page must not wait for it for ever. */
const REQUEST_LIMIT_MS = 30_000;

/**
 * A run that takes longer (a tab may wait for another one's) is not waited for any more: the page
 * stops polling and shows what there is.
 */
const COLLECTING_LIMIT_MS = 120_000;

/** Sessions that the page collects for at most: a browser whose cookie never settles gets no more. */
const MAX_SESSIONS = 3;

/** Held while `POST /session` is under way, by one tab of the browser at a time. */
const SESSION_LOCK = 'nunchi-demo:session';
/** How long to wait for the other tabs before the page opens its session all the same. */
const SESSION_LOCK_WAIT_MS = 10_000;

/** How often to ask for the report while values are being collected: little of it changes. */
const COLLECTING_POLL_MS = 2000;

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DataSourceError('aborted', 'aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DataSourceError('aborted', 'aborted'));
      },
      { once: true },
    );
  });

function errorFor(response: Response): DataSourceError {
  const { status } = response;
  if (status === 404) return new DataSourceError('Not found.', 'not-found');
  if (status === 410) return new DataSourceError('Expired.', 'expired');
  // The fingerprint a re-visit test needs is not computed yet.
  if (status === 409) return new DataSourceError('Not ready.', 'not-ready');
  const seconds = Number(response.headers.get('retry-after'));
  const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
  if (status === 429)
    return new DataSourceError('Too many requests.', 'rate-limited', retryAfterMs);
  return new DataSourceError(
    `Server answered ${status}.`,
    'server',
    status === 503 ? retryAfterMs : undefined,
  );
}

/**
 * How long to wait before a poll that failed is worth another try: as long as the server asks, or
 * a few intervals for a failure on the way that earlier polls did not have. null: the page says
 * that it failed.
 */
function retryDelay(error: unknown, interval: number, reported: boolean): number | null {
  if (!(error instanceof DataSourceError)) return null;
  if (error.retryAfterMs !== undefined) return error.retryAfterMs;
  const passing =
    error.code === 'rate-limited' ||
    (reported && (error.code === 'server' || error.code === 'network'));
  return passing ? interval * 5 : null;
}

/** The session that `POST /session` answered; null when the answer is not one. */
async function pageSession(response: Response): Promise<PageSession | null> {
  const answer = (await response.json().catch(() => null)) as Partial<
    Record<keyof PageSession, unknown>
  > | null;
  if (typeof answer?.sid !== 'string' || typeof answer.nonce !== 'string') return null;
  const replaced = Array.isArray(answer.replaced) ? answer.replaced : [];
  return {
    sid: answer.sid,
    nonce: answer.nonce,
    replaced: replaced.filter((sid): sid is string => typeof sid === 'string'),
  };
}

/**
 * Runs `work` while no other tab of this browser does, so that the second one's `POST /session`
 * carries the cookie that the first one's answer sets. It runs at once where the browser has no
 * locks, and after a while when another tab keeps the lock.
 */
async function inTurn<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const waiting = new AbortController();
  const giveUp = () => waiting.abort();
  const timer = setTimeout(giveUp, SESSION_LOCK_WAIT_MS);
  signal.addEventListener('abort', giveUp, { once: true });
  let started = null as Promise<T> | null;
  try {
    await navigator.locks.request(SESSION_LOCK, { signal: waiting.signal }, async () => {
      started = work();
      await started;
    });
  } catch {
    // No lock to be had, or `work` failed: what it came to is told below.
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', giveUp);
  }
  return started ?? work();
}

/** Whether values of the browser went out that the server did not refuse. */
const sentValues = ({ sent }: Collection): boolean =>
  sent.some(
    ({ kind, count, answer }) =>
      kind === 'payload' && count !== null && count > 0 && answer !== 'refused',
  );

/** The collection of the browser's values for one session. */
interface Run {
  /** It is over, or not waited for any more: what may still come of it changes nothing. */
  over: boolean;
  /** Resolves once it is over; never rejects. */
  readonly ended: Promise<void>;
  /** What it did so far. */
  readonly state: () => Collection;
  stop(): void;
}

export class LiveDataSource implements DemoDataSource {
  readonly kind = 'live' as const;
  private session: Promise<PageSession | null> | null = null;
  private readonly base: string;
  /** Ends every collection for good: nothing about the browser is sent after it aborts. */
  private readonly stop = new AbortController();
  /** What was done for each session of the page; the last one is the visit's. */
  private readonly collections: Collection[] = [NOT_COLLECTED];

  constructor(private readonly options: LiveSourceOptions) {
    this.base = options.apiBase.replace(/\/+$/, '');
  }

  /** Sends a request and reads its answer, which counts as lost after `REQUEST_LIMIT_MS`. */
  private async exchange<T>(
    method: string,
    path: string,
    read: (response: Response) => Promise<T>,
    { body, signal }: { readonly body?: unknown; readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    const doFetch = this.options.fetch ?? globalThis.fetch.bind(globalThis);
    const limit = new AbortController();
    const abort = () => limit.abort();
    const timer = setTimeout(abort, REQUEST_LIMIT_MS);
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const failed = (error: unknown, code: 'network' | 'server') => {
      if (signal?.aborted) return new DataSourceError('aborted', 'aborted');
      const message = error instanceof Error ? error.message : String(error);
      return new DataSourceError(message, limit.signal.aborted ? 'network' : code);
    };
    try {
      let response: Response;
      try {
        response = await doFetch(`${this.base}${path}`, {
          method,
          credentials: 'include',
          headers: {
            accept: 'application/json',
            // Every state change says JSON, with or without a body: the server's CSRF check.
            ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: limit.signal,
        });
      } catch (error) {
        throw failed(error, 'network');
      }
      if (!response.ok) throw errorFor(response);
      try {
        return await read(response);
      } catch (error) {
        // An abort after the headers arrived breaks the body read.
        throw failed(error, 'server');
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  private request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.exchange(method, path, async (response) => (await response.json()) as T, {
      body,
      ...(signal ? { signal } : {}),
    });
  }

  /** Opens the server session once (`POST /session`); its answer sets the session cookie. */
  private openSession(signal: AbortSignal): Promise<PageSession | null> {
    this.session ??= inTurn(
      () => this.exchange('POST', '/session', pageSession, { signal }),
      signal,
    ).catch((error: unknown) => {
      this.session = null;
      throw error;
    });
    return this.session;
  }

  /** Records what became of the collection for the session at `index`, and tells the page. */
  private collected(
    index: number,
    state: Collection,
    onCollection: (state: Collection) => void,
  ): void {
    this.collections[index] = state;
    // What was sent for a session that the visit left was sent all the same.
    const sent = this.collections.flatMap((collection) => collection.sent);
    onCollection({ ...(this.collections.at(-1) ?? state), sent });
  }

  /**
   * Starts the collection for a session. It is over when its run is, at once when it is stopped,
   * or after `COLLECTING_LIMIT_MS`.
   */
  private collect(session: PageSession | null, onCollection: (state: Collection) => void): Run {
    const { collect } = this.options;
    const index = this.collections.length - 1;
    const stop = new AbortController();
    const { signal } = stop;
    if (this.stop.signal.aborted) stop.abort();
    this.stop.signal.addEventListener('abort', () => stop.abort(), { once: true });

    let state = this.collections[index] ?? NOT_COLLECTED;
    const onChange = (next: Collection) => {
      state = next;
      this.collected(index, next, onCollection);
    };
    const fail = () => onChange({ ...state, phase: signal.aborted ? 'stopped' : 'failed' });
    const work = async () => {
      if (!collect) return;
      if (!session || signal.aborted) {
        fail();
        return;
      }
      const stopped = new Promise<void>((resolve) => {
        const onStop = () => {
          if (OPEN_ENDED.has(state.phase)) onChange({ ...state, phase: 'stopped', retryAt: null });
          resolve();
        };
        signal.addEventListener('abort', onStop, { once: true });
      });
      const running = collect(session, { signal, onChange }).catch(fail);
      // The run still reports what it came to; the page need not wait for that.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, COLLECTING_LIMIT_MS);
      });
      await Promise.race([running, stopped, limit]);
      clearTimeout(timer);
    };
    const run: Run = {
      over: false,
      ended: work().then(() => {
        run.over = true;
      }),
      state: () => state,
      stop: () => stop.abort(),
    };
    return run;
  }

  stopCollecting(): void {
    this.stop.abort();
  }

  /**
   * Polls the report until it is complete (docs/specs/demo-api.md, `GET /v1/report`): at most
   * `maxWaitMs`, which start again when the collection ends, as the layers of the browser and of
   * the analysis can only come after it.
   *
   * - The page collects only for the session that its last report named: the one that the visitor
   *   can see and delete. The cookie may come to name another one, as when two tabs opened one
   *   each at the same time. The collection for the first one then ends for good, and the page
   *   enters the other with `POST /session`.
   * - The server keeps showing an analysis until the next one, also when the page has sent values
   *   since. So the analysis counts as not there while the values are being collected, and, when
   *   the page sent any, until another one replaces it or the time is over.
   */
  async loadReport(
    onUpdate: (report: VisitorReport) => void,
    signal: AbortSignal,
    onCollection: (state: Collection) => void = () => {},
  ): Promise<VisitorReport> {
    const sleep = this.options.sleep ?? defaultSleep;
    const interval = this.options.pollIntervalMs ?? 400;
    const maxWait = this.options.maxWaitMs ?? 15_000;
    let deadline = Date.now() + maxWait;
    let session: PageSession | null = null;
    let entered = false;
    let run = null as Run | null;
    let report = null as VisitorReport | null;
    /** The last report that was asked for before the page sent the browser's values. */
    let unsent = null as VisitorReport | null;
    /** The analysis of `report` is not shown. */
    let withheld = false;

    // While the values are being collected there is no deadline: that run ends by itself.
    const over = (at: number) => (run === null || run.over) && at >= deadline;
    /** Waits; a run that ends meanwhile ends the wait too, as it sets another deadline. */
    const pause = async (ms: number) => {
      const wait = sleep(ms, signal);
      await (run && !run.over ? Promise.race([wait, run.ended]) : wait);
    };
    const start = (): Run => {
      const started = this.collect(session, onCollection);
      void started.ended.then(() => {
        if (run === started) deadline = Date.now() + maxWait;
      });
      return started;
    };

    try {
      for (;;) {
        let next: VisitorReport;
        const early = run === null || !sentValues(run.state());
        try {
          // Once a deletion was asked for, `POST /session` would open a visit that it misses.
          if (!entered && !this.stop.signal.aborted) session = await this.openSession(signal);
          entered = true;
          next = await this.request<VisitorReport>('GET', '/v1/report', undefined, signal);
        } catch (error) {
          // Polling has its own rate limit (about 120 requests a minute per session): wait as
          // told, within the deadline.
          const delay = retryDelay(error, interval, report !== null);
          if (delay === null) throw error;
          const until = Date.now() + delay;
          if (!over(until)) await pause(delay);
          if (over(until)) throw error;
          const rest = until - Date.now();
          if (rest > 0) await sleep(rest, signal);
          continue;
        }
        // Every answer carries a new `generatedAt`: report only real changes, and keep the objects
        // of the layers that did not change.
        const merged = keepUnchanged(report, next);
        report = merged.report;
        if (early) unsent = report;

        if (this.strayed(session, report)) {
          const left = run;
          run = null;
          if (left) {
            // The page goes on with the other session, so it does not say that it has stopped.
            this.collections.push({ ...NOT_COLLECTED, phase: 'collecting' });
            deadline = Date.now() + maxWait;
            left.stop();
          }
          if (this.collections.length <= MAX_SESSIONS) {
            this.session = null;
            entered = false;
          }
        } else {
          run ??= start();
          if (!this.options.collect) await run.ended;
        }

        const timeUp = over(Date.now());
        const current =
          run !== null &&
          (sentValues(run.state()) ? !sameAnalysis(unsent ?? report, report) : run.over);
        const withhold = !current && !timeUp && hasAnalysis(report);
        if (merged.changed || withhold !== withheld)
          onUpdate(withhold ? withoutAnalysis(report) : report);
        withheld = withhold;
        if (timeUp || (run?.over && current && isComplete(report))) return report;
        await pause(run && !run.over ? COLLECTING_POLL_MS : interval);
      }
    } catch (error) {
      // What there is stays on the page.
      if (report && withheld) onUpdate(report);
      throw error;
    } finally {
      // The session that the reports name was never entered: nothing is collected for it.
      if (report && !run) {
        const phase = this.stop.signal.aborted ? 'stopped' : 'failed';
        this.collected(this.collections.length - 1, { ...NOT_COLLECTED, phase }, onCollection);
      }
    }
  }

  /**
   * Whether the report is of another session than the one that the page entered. It does not
   * matter any more once the collection was stopped for good: nothing is sent for either.
   */
  private strayed(session: PageSession | null, report: VisitorReport): boolean {
    if (!this.options.collect || !session || this.stop.signal.aborted) return false;
    return report.sessionId !== session.sid;
  }

  /**
   * Waits for the opening of the session, when one is under way. A call that needs the session,
   * or that deletes it, never overtakes `POST /session`: a deletion answered first would leave the
   * session that opens after it on the server, and any other call would find none.
   */
  private async opened(): Promise<void> {
    await this.session?.catch(() => undefined);
  }

  async setContribution(contribute: boolean): Promise<StorageState> {
    await this.opened();
    return this.request('PUT', '/v1/report/contribution', { contribute });
  }

  async deleteResults(): Promise<StorageState> {
    // At once, and whatever comes of the deletion: the visitor wants nothing more sent.
    this.stopCollecting();
    await this.opened();
    const storage = await this.request<StorageState>('DELETE', '/v1/report');
    this.options.forget?.();
    return storage;
  }

  async startRevisitTest(): Promise<RevisitTest> {
    await this.opened();
    return this.request('POST', '/v1/revisit-tests', {});
  }

  async checkRevisit(testId: string): Promise<RevisitResult> {
    await this.opened();
    return this.request('GET', `/v1/revisit-tests/${encodeURIComponent(testId)}/result`);
  }
}
