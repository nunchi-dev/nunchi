import { syntheticAnomalies, syntheticStats } from '../mock/synthetic.js';
import type { Anomaly, AnomalyPage, AnomalyQuery, ReportStats } from './model.js';

/**
 * Everything the dashboard reads. The UI depends only on this interface, so the sample source and
 * the analysis API are interchangeable.
 */
export interface StatsDataSource {
  readonly kind: 'sample' | 'live' | 'snapshot';
  loadStats(signal: AbortSignal): Promise<ReportStats>;
  loadAnomalies(query: AnomalyQuery, signal: AbortSignal): Promise<AnomalyPage>;
}

export class StatsSourceError extends Error {
  override readonly name = 'StatsSourceError';
  constructor(
    message: string,
    readonly status: number | null,
    /** The `code` of the server's problem details (RFC 9457), such as `no-stats`, if it sent one. */
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

/** The `code` of a problem-details body (`application/problem+json`), or null. */
async function problemCode(response: Response): Promise<string | null> {
  if (!/^application\/problem\+json\b/i.test(response.headers.get('content-type') ?? ''))
    return null;
  try {
    const body: unknown = await response.json();
    const code = body !== null && typeof body === 'object' ? Reflect.get(body, 'code') : undefined;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

export const PAGE_SIZE = 20;

/** Filters and pages anomalies held in memory, as `/v1/anomalies` does on the server. */
function pageOf(anomalies: readonly Anomaly[], query: AnomalyQuery): AnomalyPage {
  const matching = anomalies.filter(
    (a) =>
      (!query.os || a.os === query.os) &&
      (!query.kind || a.kind === query.kind) &&
      (!query.severity || a.severity === query.severity),
  );
  const start = Number(query.cursor ?? 0) || 0;
  const end = start + PAGE_SIZE;
  return { items: matching.slice(start, end), next: end < matching.length ? String(end) : null };
}

/** Synthetic statistics computed in the browser; nothing is fetched. */
export class SampleStatsSource implements StatsDataSource {
  readonly kind = 'sample' as const;
  private stats: ReportStats | null = null;
  private anomalies: Anomaly[] | null = null;

  constructor(private readonly options: { readonly seed?: number; readonly now?: Date } = {}) {}

  private compute(): ReportStats {
    this.stats ??= syntheticStats({
      seed: this.options.seed ?? 1,
      ...(this.options.now ? { now: this.options.now } : {}),
    });
    return this.stats;
  }

  async loadStats(): Promise<ReportStats> {
    return this.compute();
  }

  async loadAnomalies(query: AnomalyQuery): Promise<AnomalyPage> {
    this.anomalies ??= syntheticAnomalies(this.compute(), 120, this.options.seed ?? 1);
    return pageOf(this.anomalies, query);
  }
}

/**
 * Why a live source cannot list anomalies for this page: the capture server lets other origins
 * read `/v1/stats` only (`-stats-origins`), never `/v1/anomalies`.
 */
export const NOT_SHARED = 'not-shared';

/**
 * The problem code of the dev relay's 502 when the listener refused the relay's own token (the
 * same value as `RELAY_UNAUTHORIZED` in dev-proxy.ts): nothing the reader does on the page helps.
 */
export const RELAY_UNAUTHORIZED = 'relay-unauthorized';

/**
 * Client for the statistics API proposed in docs/proposals/W7-contract.md (section 6).
 *
 * It sends no cookies: the server answers another origin without
 * `Access-Control-Allow-Credentials`, so a browser drops a response to a request that carries
 * credentials. A listener with a token takes it as `Authorization: Bearer`, set with
 * {@link LiveStatsSource.setToken}.
 */
export class LiveStatsSource implements StatsDataSource {
  readonly kind = 'live' as const;
  /** Whether the API is on another origin than the page, where only the statistics are shared. */
  readonly crossOrigin: boolean;
  private readonly base: string;
  private token: string | null = null;

  constructor(
    apiBase: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
    pageUrl: string = globalThis.location?.href ?? 'https://page.invalid/',
  ) {
    this.base = apiBase.replace(/\/+$/, '');
    this.crossOrigin = new URL(apiBase, pageUrl).origin !== new URL(pageUrl).origin;
  }

  /** Whether the page can list anomalies from this API. */
  get anomaliesShared(): boolean {
    return !this.crossOrigin;
  }

  get hasToken(): boolean {
    return this.token !== null;
  }

  /** The listener's bearer token, or null to send none. */
  setToken(token: string | null): void {
    const trimmed = token?.trim() ?? '';
    this.token = trimmed === '' ? null : trimmed;
  }

  private async get<T>(path: string, signal: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.token !== null) headers.authorization = `Bearer ${this.token}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}${path}`, {
        credentials: 'omit',
        headers,
        signal,
      });
    } catch (error) {
      throw new StatsSourceError(error instanceof Error ? error.message : String(error), null);
    }
    if (!response.ok)
      throw new StatsSourceError(
        `Server answered ${response.status}.`,
        response.status,
        await problemCode(response),
      );
    return (await response.json()) as T;
  }

  loadStats(signal: AbortSignal): Promise<ReportStats> {
    return this.get('/v1/stats', signal);
  }

  async loadAnomalies(query: AnomalyQuery, signal: AbortSignal): Promise<AnomalyPage> {
    if (this.crossOrigin)
      throw new StatsSourceError(
        'The server lists anomalies to its own origin only.',
        null,
        NOT_SHARED,
      );
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value) params.set(key, String(value));
    const search = params.toString();
    return this.get(`/v1/anomalies${search ? `?${search}` : ''}`, signal);
  }
}

/**
 * A snapshot of a server's statistics, written by `scripts/snapshot.mjs` (see the README): what
 * `GET /v1/stats` answered (null for `no-stats`) and, unless left out, every anomaly the server
 * listed, newest first.
 */
export interface StatsSnapshot {
  readonly snapshotVersion: 1;
  readonly takenAt: string;
  readonly stats: ReportStats | null;
  readonly anomalies: { readonly items: readonly Anomaly[]; readonly truncated: boolean } | null;
}

/** Reads a statistics snapshot: one static JSON file, fetched once. */
export class SnapshotStatsSource implements StatsDataSource {
  readonly kind = 'snapshot' as const;
  /** The loaded snapshot, once a load has finished. */
  snapshot: StatsSnapshot | null = null;
  private loading: Promise<StatsSnapshot> | null = null;

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  /** Fetches the file once for every caller; a failed fetch is tried again on the next call. */
  private fetchSnapshot(): Promise<StatsSnapshot> {
    this.loading ??= (async () => {
      let response: Response;
      try {
        response = await this.fetchImpl(this.url, { headers: { accept: 'application/json' } });
      } catch (error) {
        throw new StatsSourceError(error instanceof Error ? error.message : String(error), null);
      }
      if (!response.ok)
        throw new StatsSourceError(`Server answered ${response.status}.`, response.status);
      const body = (await response.json().catch(() => null)) as StatsSnapshot | null;
      if (body?.snapshotVersion !== 1)
        throw new StatsSourceError('Not a statistics snapshot (snapshotVersion 1).', null);
      this.snapshot = body;
      return body;
    })();
    this.loading.catch(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /**
   * The snapshot for one caller. The shared fetch does not take the caller's signal, so one
   * caller's abort ends only its own wait, with the signal's reason, and not the others'.
   */
  private load(signal: AbortSignal): Promise<StatsSnapshot> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const shared = this.fetchSnapshot();
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      shared.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  async loadStats(signal: AbortSignal): Promise<ReportStats> {
    const { stats } = await this.load(signal);
    if (stats === null)
      throw new StatsSourceError('No statistics in the snapshot.', 404, 'no-stats');
    return stats;
  }

  async loadAnomalies(query: AnomalyQuery, signal: AbortSignal): Promise<AnomalyPage> {
    const { anomalies } = await this.load(signal);
    return pageOf(anomalies?.items ?? [], query);
  }
}
