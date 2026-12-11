import {
  DEFAULT_RETENTION_MS,
  generateCollectPayload,
  generateReport,
  generateRevisitResult,
  keptBriefly,
  NOTHING_STORED,
} from '../mock/generate.js';
import type { PersonaId } from '../mock/personas.js';
import type { Collection } from './collection.js';
import {
  type EarlierContributions,
  keepUnchanged,
  type ReportLayer,
  type RevisitResult,
  type RevisitTest,
  type StorageState,
  type VisitorReport,
} from './model.js';
import { DataSourceError, type DemoDataSource } from './source.js';

export interface SampleSourceOptions {
  readonly persona: PersonaId;
  readonly seed?: number;
  /** Milliseconds after which each layer "arrives"; zero in tests. */
  readonly delays?: Partial<Record<ReportLayer, number>>;
  readonly now?: () => Date;
  /** How long a re-visit test keeps the saved fingerprint, at most until the visit's data goes. */
  readonly revisitTtlMs?: number;
  /** Data retention for contributions, in days; a visit alone is kept for an hour. */
  readonly retentionDays?: number;
  /** A returning contributor: sessions contributed on earlier visits that are still kept. */
  readonly earlierContributions?: EarlierContributions;
}

const DEFAULT_DELAYS: Record<ReportLayer, number> = {
  network: 150,
  browser: 600,
  verdicts: 900,
  uniqueness: 1100,
  adapters: 1200,
};

const sleep = (ms: number, signal: AbortSignal) =>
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

/**
 * Generated data that behaves like the live API: layers arrive one after another, contribution and
 * deletion change the storage state, and re-visit tests expire. Nothing leaves the browser.
 */
export class SampleDataSource implements DemoDataSource {
  readonly kind = 'sample' as const;
  private storage: StorageState;
  private readonly tests = new Map<string, RevisitTest>();
  private readonly now: () => Date;
  private readonly visitedAt: Date;
  /** The visit's data was deleted, and with it the session. */
  private ended = false;

  constructor(private readonly options: SampleSourceOptions) {
    this.now = options.now ?? (() => new Date());
    this.visitedAt = this.now();
    this.storage = {
      ...keptBriefly(this.visitedAt),
      earlierContributions: options.earlierContributions ?? null,
    };
  }

  private report(layers: readonly ReportLayer[]): VisitorReport {
    return generateReport(this.options.persona, {
      seed: this.options.seed ?? 0,
      now: this.now(),
      layers,
      storage: this.storage,
    });
  }

  async loadReport(
    onUpdate: (report: VisitorReport) => void,
    signal: AbortSignal,
    onCollection?: (state: Collection) => void,
  ): Promise<VisitorReport> {
    onCollection?.(this.collection());
    const delays = { ...DEFAULT_DELAYS, ...this.options.delays };
    const order = (Object.keys(delays) as ReportLayer[]).sort((a, b) => delays[a] - delays[b]);
    const arrived: ReportLayer[] = [];
    let elapsed = 0;
    let latest = this.report(arrived);
    for (const layer of order) {
      await sleep(Math.max(0, delays[layer] - elapsed), signal);
      elapsed = delays[layer];
      arrived.push(layer);
      // Like the live source: the layers that arrived earlier keep their objects.
      latest = keepUnchanged(latest, this.report(arrived)).report;
      onUpdate(latest);
    }
    return latest;
  }

  /** After a deletion the session is gone, as on the server: what needs it answers "not found". */
  private session(): void {
    if (this.ended) throw new DataSourceError('No session: its data was deleted.', 'not-found');
  }

  async setContribution(contribute: boolean): Promise<StorageState> {
    this.session();
    if (contribute) {
      const days = this.options.retentionDays ?? 30;
      const retainUntil = new Date(this.now().getTime() + days * 86_400_000).toISOString();
      this.storage = { ...this.storage, stored: true, contributing: true, retainUntil };
      return this.storage;
    }
    // Opting out withdraws every contribution of the visitor, the earlier ones included: their
    // hour is long over, so they are deleted at once. This visit returns to its own hour. When
    // that is over too, the server's next retention sweep deletes it within a minute: the answer
    // still shows it, and from then on the session is gone.
    const until = this.visitedAt.getTime() + DEFAULT_RETENTION_MS;
    const over = until <= this.now().getTime();
    this.storage = {
      ...this.storage,
      contributing: false,
      retainUntil: new Date(until).toISOString(),
      revisitTest: over ? null : this.storage.revisitTest,
      earlierContributions: null,
    };
    if (over) {
      this.tests.clear();
      this.ended = true;
    }
    return this.storage;
  }

  async deleteResults(): Promise<StorageState> {
    this.tests.clear();
    this.storage = NOTHING_STORED;
    this.ended = true;
    return this.storage;
  }

  async startRevisitTest(): Promise<RevisitTest> {
    this.session();
    const created = this.now();
    const ttl = this.options.revisitTtlMs ?? 15 * 60_000;
    // The test never outlives the visit's data.
    const ends = this.storage.retainUntil ? new Date(this.storage.retainUntil).getTime() : Infinity;
    const test: RevisitTest = {
      testId: `rt_${Math.abs(this.options.seed ?? 0).toString(36)}${created.getTime().toString(36)}`,
      createdAt: created.toISOString(),
      expiresAt: new Date(Math.min(created.getTime() + ttl, ends)).toISOString(),
    };
    this.tests.set(test.testId, test);
    this.storage = { ...this.storage, stored: true, revisitTest: test };
    return test;
  }

  async checkRevisit(testId: string): Promise<RevisitResult> {
    this.session();
    const test = this.tests.get(testId);
    // A test id from another tab or an earlier page load: the sample source cannot know it, so it
    // answers as the server would for a fingerprint saved a minute ago.
    const created = test ? new Date(test.createdAt) : new Date(this.now().getTime() - 60_000);
    if (test && new Date(test.expiresAt) < this.now()) {
      throw new DataSourceError('The re-visit test has expired.', 'expired');
    }
    const elapsed = Math.max(0, Math.round((this.now().getTime() - created.getTime()) / 1000));
    return generateRevisitResult(this.options.persona, testId, elapsed);
  }

  /** The payload that a page would send for the sample browser; nothing is sent. */
  private collection(): Collection {
    const payload = generateCollectPayload(this.options.persona, {
      seed: this.options.seed ?? 0,
      now: this.now(),
    });
    const json = JSON.stringify(payload);
    return {
      phase: 'sample',
      retryAt: null,
      sent: [
        {
          id: payload.payloadId,
          kind: 'payload',
          json,
          bytes: new TextEncoder().encode(json).byteLength,
          measurements: payload.signals.length,
          answer: null,
        },
      ],
    };
  }
}
