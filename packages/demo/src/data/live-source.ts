import type { CollectPayload } from '@nunchi/sdk';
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
   * Runs the browser-side collection (the SDK) and resolves with the payload it sent. Polling
   * starts at the same time, so the network layer shows before collection finishes.
   */
  readonly collect?: () => Promise<CollectPayload | null>;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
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
  if (status === 429) {
    const seconds = Number(response.headers.get('retry-after'));
    const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
    return new DataSourceError('Too many requests.', 'rate-limited', retryAfterMs);
  }
  return new DataSourceError(`Server answered ${status}.`, 'server');
}

export class LiveDataSource implements DemoDataSource {
  readonly kind = 'live' as const;
  private payload: CollectPayload | null = null;
  private session: Promise<void> | null = null;
  private readonly base: string;

  constructor(private readonly options: LiveSourceOptions) {
    this.base = options.apiBase.replace(/\/+$/, '');
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.send(method, path, body, signal);
    try {
      return (await response.json()) as T;
    } catch (error) {
      // Aborting after the headers arrived breaks the body read with an AbortError.
      if (signal?.aborted) throw new DataSourceError('aborted', 'aborted');
      throw new DataSourceError(error instanceof Error ? error.message : String(error), 'server');
    }
  }

  private async send(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const doFetch = this.options.fetch ?? globalThis.fetch.bind(globalThis);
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
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw new DataSourceError('aborted', 'aborted');
      throw new DataSourceError(error instanceof Error ? error.message : String(error), 'network');
    }
    if (!response.ok) throw errorFor(response);
    return response;
  }

  /** Opens the server session once (`POST /session`); its answer sets the session cookie. */
  private openSession(signal: AbortSignal): Promise<void> {
    this.session ??= this.send('POST', '/session', {}, signal).then(
      () => undefined,
      (error: unknown) => {
        this.session = null;
        throw error;
      },
    );
    return this.session;
  }

  async loadReport(
    onUpdate: (report: VisitorReport) => void,
    signal: AbortSignal,
  ): Promise<VisitorReport> {
    const sleep = this.options.sleep ?? defaultSleep;
    const interval = this.options.pollIntervalMs ?? 400;
    const deadline = Date.now() + (this.options.maxWaitMs ?? 15_000);
    await this.openSession(signal);
    const collecting = this.options.collect?.().then(
      (payload) => {
        this.payload = payload;
      },
      () => undefined,
    );
    let report: VisitorReport | null = null;
    for (;;) {
      let next: VisitorReport;
      try {
        next = await this.request<VisitorReport>('GET', '/v1/report', undefined, signal);
      } catch (error) {
        // Polling has its own rate limit (about 120 requests a minute per session): wait as told,
        // within the deadline, and keep the partial report if time runs out.
        const wait = error instanceof DataSourceError && error.code === 'rate-limited';
        const delay = wait ? (error.retryAfterMs ?? interval * 5) : 0;
        if (!wait || Date.now() + delay >= deadline) {
          if (report && wait) break;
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
      if (isComplete(report) || Date.now() >= deadline) break;
      await sleep(interval, signal);
    }
    await collecting;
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
    await this.opened();
    return this.request('DELETE', '/v1/report');
  }

  async startRevisitTest(): Promise<RevisitTest> {
    await this.opened();
    return this.request('POST', '/v1/revisit-tests', {});
  }

  async checkRevisit(testId: string): Promise<RevisitResult> {
    await this.opened();
    return this.request('GET', `/v1/revisit-tests/${encodeURIComponent(testId)}/result`);
  }

  rawPayload(): CollectPayload | null {
    return this.payload;
  }
}
