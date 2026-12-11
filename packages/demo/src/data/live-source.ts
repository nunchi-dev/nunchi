import {
  type CollectHook,
  type Collection,
  type CollectionPhase,
  NOT_COLLECTED,
  type PageSession,
} from './collection.js';
import {
  isComplete,
  keepUnchanged,
  type RevisitResult,
  type RevisitTest,
  type StorageState,
  type VisitorReport,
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
   * Runs the browser-side collection (the SDK). It starts with the first report, which shows the
   * network layer already and proves that the visitor can see the visit and delete it.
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

export class LiveDataSource implements DemoDataSource {
  readonly kind = 'live' as const;
  private session: Promise<PageSession | null> | null = null;
  private readonly base: string;
  /** Ends the collection for good: nothing about the browser is sent after it aborts. */
  private readonly stop = new AbortController();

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
    this.session ??= this.exchange('POST', '/session', pageSession, { signal }).catch(
      (error: unknown) => {
        this.session = null;
        throw error;
      },
    );
    return this.session;
  }

  /** Opens the session, waiting as long as a busy server asks when that is before `deadline`. */
  private async enter(signal: AbortSignal, deadline: number): Promise<PageSession | null> {
    const sleep = this.options.sleep ?? defaultSleep;
    for (;;) {
      try {
        return await this.openSession(signal);
      } catch (error) {
        const delay = error instanceof DataSourceError ? error.retryAfterMs : undefined;
        if (delay === undefined || Date.now() + delay >= deadline) throw error;
        await sleep(delay, signal);
      }
    }
  }

  /**
   * Runs the collection for a session. Resolves when it is over, at once when it is stopped, or
   * after `COLLECTING_LIMIT_MS`; never rejects.
   */
  private async collect(
    session: PageSession | null,
    onCollection: (state: Collection) => void,
  ): Promise<void> {
    const { signal } = this.stop;
    let state = NOT_COLLECTED;
    const onChange = (next: Collection) => {
      state = next;
      onCollection(next);
    };
    const fail = () => onChange({ ...state, phase: signal.aborted ? 'stopped' : 'failed' });
    if (!this.options.collect) return;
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
    const run = this.options.collect(session, { signal, onChange }).catch(fail);
    // The run still reports what it came to; the page need not wait for that.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, COLLECTING_LIMIT_MS);
    });
    await Promise.race([run, stopped, limit]);
    clearTimeout(timer);
  }

  stopCollecting(): void {
    this.stop.abort();
  }

  /**
   * Polls the report until it is complete (docs/specs/demo-api.md, `GET /v1/report`): at most
   * `maxWaitMs`, which start again when the collection ends, as the layers of the browser and of
   * the analysis can only come after it.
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
    const session = await this.enter(signal, deadline);
    let report: VisitorReport | null = null;
    let collecting: Promise<void> | null = null;
    let collected = false;
    // While the values are being collected there is no deadline: that run ends by itself.
    const over = (at: number) => (collecting === null || collected) && at >= deadline;
    for (;;) {
      let next: VisitorReport;
      try {
        next = await this.request<VisitorReport>('GET', '/v1/report', undefined, signal);
      } catch (error) {
        // Polling has its own rate limit (about 120 requests a minute per session): wait as told,
        // within the deadline, and keep the partial report if time runs out.
        const delay = retryDelay(error, interval, report !== null);
        if (delay === null) throw error;
        if (over(Date.now() + delay)) {
          if (report) break;
          throw error;
        }
        await sleep(delay, signal);
        continue;
      }
      // Every answer carries a new `generatedAt`: report only real changes, and keep the objects of
      // the layers that did not change.
      const merged = keepUnchanged(report, next);
      report = merged.report;
      if (merged.changed) onUpdate(report);
      collecting ??= this.collect(session, onCollection).then(() => {
        collected = true;
        deadline = Date.now() + maxWait;
      });
      if (!this.options.collect) await collecting;
      if (collected && (isComplete(report) || Date.now() >= deadline)) break;
      if (collected) await sleep(interval, signal);
      else {
        const pause = report.network === null ? interval : COLLECTING_POLL_MS;
        await Promise.race([sleep(pause, signal), collecting]);
      }
    }
    return report;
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
