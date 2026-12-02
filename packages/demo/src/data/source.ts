import type { CollectPayload } from '@nunchi/sdk';
import type { RevisitResult, RevisitTest, StorageState, VisitorReport } from './model.js';

/**
 * Everything the demo needs from the outside world. The UI depends only on this interface, so the
 * sample source (generated data) and the live source (the Nunchi server API) are interchangeable.
 */
export interface DemoDataSource {
  readonly kind: 'sample' | 'live';
  /**
   * Loads the visitor's report. `onUpdate` receives the latest report every time a layer arrives;
   * the promise resolves with the complete report, or with the last partial one when the producer
   * stops before every layer is ready.
   */
  loadReport(
    onUpdate: (report: VisitorReport) => void,
    signal: AbortSignal,
  ): Promise<VisitorReport>;
  /**
   * Opts in to, or out of, the research dataset. Default: not contributing, and the visit's data is
   * kept for at most an hour; contributing keeps it 30 days. Opting out withdraws every
   * contribution of the visitor: this session's and those of earlier visits.
   */
  setContribution(contribute: boolean): Promise<StorageState>;
  /**
   * Deletes everything kept about this session, including a contribution and a re-visit test, and
   * every earlier contribution of the visitor.
   */
  deleteResults(): Promise<StorageState>;
  /** Keeps the current fingerprint for a short time so that a second visit can be compared. */
  startRevisitTest(): Promise<RevisitTest>;
  /** Compares the current visit with the fingerprint saved by `startRevisitTest`. */
  checkRevisit(testId: string): Promise<RevisitResult>;
  /** The raw signals the browser reported, for the evidence view; null when unavailable. */
  rawPayload(): CollectPayload | null;
}

export class DataSourceError extends Error {
  override readonly name = 'DataSourceError';
  constructor(
    message: string,
    readonly code:
      | 'network'
      | 'not-found'
      | 'expired'
      | 'not-ready'
      | 'rate-limited'
      | 'server'
      | 'aborted',
    /** For `rate-limited`: the server's Retry-After, in milliseconds. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}
