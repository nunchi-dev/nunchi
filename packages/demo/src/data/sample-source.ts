import type { CollectPayload } from '@nunchi/sdk';
import {
  generateCollectPayload,
  generateReport,
  generateRevisitResult,
  NOTHING_STORED,
} from '../mock/generate.js';
import type { PersonaId } from '../mock/personas.js';
import type {
  ReportLayer,
  RevisitResult,
  RevisitTest,
  StorageState,
  VisitorReport,
} from './model.js';
import { DataSourceError, type DemoDataSource } from './source.js';

export interface SampleSourceOptions {
  readonly persona: PersonaId;
  readonly seed?: number;
  /** Milliseconds after which each layer "arrives"; zero in tests. */
  readonly delays?: Partial<Record<ReportLayer, number>>;
  readonly now?: () => Date;
  /** How long a re-visit test keeps the saved fingerprint. */
  readonly revisitTtlMs?: number;
  /** Data retention for contributions, in days. */
  readonly retentionDays?: number;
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
  private storage: StorageState = NOTHING_STORED;
  private payload: CollectPayload | null = null;
  private readonly tests = new Map<string, RevisitTest>();
  private readonly now: () => Date;

  constructor(private readonly options: SampleSourceOptions) {
    this.now = options.now ?? (() => new Date());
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
  ): Promise<VisitorReport> {
    const delays = { ...DEFAULT_DELAYS, ...this.options.delays };
    const order = (Object.keys(delays) as ReportLayer[]).sort((a, b) => delays[a] - delays[b]);
    const arrived: ReportLayer[] = [];
    let elapsed = 0;
    let latest = this.report(arrived);
    for (const layer of order) {
      await sleep(Math.max(0, delays[layer] - elapsed), signal);
      elapsed = delays[layer];
      arrived.push(layer);
      latest = this.report(arrived);
      onUpdate(latest);
    }
    return latest;
  }

  async setContribution(contribute: boolean): Promise<StorageState> {
    const days = this.options.retentionDays ?? 30;
    const retainUntil = new Date(this.now().getTime() + days * 86_400_000).toISOString();
    this.storage = {
      ...this.storage,
      contributing: contribute,
      retainUntil: contribute ? retainUntil : null,
      stored: contribute || this.storage.revisitTest !== null,
    };
    return this.storage;
  }

  async deleteResults(): Promise<StorageState> {
    this.tests.clear();
    this.storage = NOTHING_STORED;
    return this.storage;
  }

  async startRevisitTest(): Promise<RevisitTest> {
    const created = this.now();
    const ttl = this.options.revisitTtlMs ?? 15 * 60_000;
    const test: RevisitTest = {
      testId: `rt_${Math.abs(this.options.seed ?? 0).toString(36)}${created.getTime().toString(36)}`,
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + ttl).toISOString(),
    };
    this.tests.set(test.testId, test);
    this.storage = { ...this.storage, stored: true, revisitTest: test };
    return test;
  }

  async checkRevisit(testId: string): Promise<RevisitResult> {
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

  rawPayload(): CollectPayload {
    this.payload ??= generateCollectPayload(this.options.persona, {
      seed: this.options.seed ?? 0,
      now: this.now(),
    });
    return this.payload;
  }
}
