import { syntheticAnomalies, syntheticStats } from '../mock/synthetic.js';
import type { Anomaly, AnomalyPage, AnomalyQuery, ReportStats } from './model.js';

/**
 * Everything the dashboard reads. The UI depends only on this interface, so the sample source and
 * the analysis API are interchangeable.
 */
export interface StatsDataSource {
  readonly kind: 'sample' | 'live';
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
    const matching = this.anomalies.filter(
      (a) =>
        (!query.os || a.os === query.os) &&
        (!query.kind || a.kind === query.kind) &&
        (!query.severity || a.severity === query.severity),
    );
    const start = Number(query.cursor ?? 0) || 0;
    const end = start + PAGE_SIZE;
    return { items: matching.slice(start, end), next: end < matching.length ? String(end) : null };
  }
}

/** Client for the statistics API proposed in docs/proposals/W7-contract.md (section 6). */
export class LiveStatsSource implements StatsDataSource {
  readonly kind = 'live' as const;
  private readonly base: string;

  constructor(
    apiBase: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.base = apiBase.replace(/\/+$/, '');
  }

  private async get<T>(path: string, signal: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}${path}`, {
        credentials: 'include',
        headers: { accept: 'application/json' },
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

  loadAnomalies(query: AnomalyQuery, signal: AbortSignal): Promise<AnomalyPage> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value) params.set(key, String(value));
    const search = params.toString();
    return this.get(`/v1/anomalies${search ? `?${search}` : ''}`, signal);
  }
}
