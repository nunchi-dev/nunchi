import type { CollectPayload } from '@nunchi/sdk';
import {
  isComplete,
  type RevisitResult,
  type RevisitTest,
  type StorageState,
  type VisitorReport,
} from './model.js';
import { DataSourceError, type DemoDataSource } from './source.js';

// Client for the demo API proposed in docs/proposals/W7-contract.md. The session is identified by
// the server's session cookie, so every request sends credentials.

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

function errorFor(status: number): DataSourceError {
  if (status === 404) return new DataSourceError('Not found.', 'not-found');
  if (status === 410) return new DataSourceError('Expired.', 'expired');
  if (status === 429) return new DataSourceError('Too many requests.', 'rate-limited');
  return new DataSourceError(`Server answered ${status}.`, 'server');
}

export class LiveDataSource implements DemoDataSource {
  readonly kind = 'live' as const;
  private payload: CollectPayload | null = null;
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
    const doFetch = this.options.fetch ?? globalThis.fetch.bind(globalThis);
    let response: Response;
    try {
      response = await doFetch(`${this.base}${path}`, {
        method,
        credentials: 'include',
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw new DataSourceError('aborted', 'aborted');
      throw new DataSourceError(error instanceof Error ? error.message : String(error), 'network');
    }
    if (!response.ok) throw errorFor(response.status);
    return (await response.json()) as T;
  }

  async loadReport(
    onUpdate: (report: VisitorReport) => void,
    signal: AbortSignal,
  ): Promise<VisitorReport> {
    const sleep = this.options.sleep ?? defaultSleep;
    const interval = this.options.pollIntervalMs ?? 400;
    const deadline = Date.now() + (this.options.maxWaitMs ?? 15_000);
    const collecting = this.options.collect?.().then(
      (payload) => {
        this.payload = payload;
      },
      () => undefined,
    );
    let last = '';
    let report: VisitorReport | null = null;
    for (;;) {
      report = await this.request<VisitorReport>('GET', '/v1/report', undefined, signal);
      const serialized = JSON.stringify(report);
      if (serialized !== last) {
        last = serialized;
        onUpdate(report);
      }
      if (isComplete(report) || Date.now() >= deadline) break;
      await sleep(interval, signal);
    }
    await collecting;
    return report;
  }

  setContribution(contribute: boolean): Promise<StorageState> {
    return this.request('PUT', '/v1/report/contribution', { contribute });
  }

  deleteResults(): Promise<StorageState> {
    return this.request('DELETE', '/v1/report');
  }

  startRevisitTest(): Promise<RevisitTest> {
    return this.request('POST', '/v1/revisit-tests', {});
  }

  checkRevisit(testId: string): Promise<RevisitResult> {
    return this.request('GET', `/v1/revisit-tests/${encodeURIComponent(testId)}/result`);
  }

  rawPayload(): CollectPayload | null {
    return this.payload;
  }
}
