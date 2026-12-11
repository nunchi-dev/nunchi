import type { Collection } from './collection.js';
import type { RevisitResult, RevisitTest, StorageState, VisitorReport } from './model.js';

/**
 * Everything the demo needs from the outside world. The UI depends only on this interface, so the
 * sample source (generated data) and the live source (the Nunchi server API) are interchangeable.
 */
export interface DemoDataSource {
  readonly kind: 'sample' | 'live';
  /**
   * Loads the visitor's report. `onUpdate` receives the latest report every time it changes (a new
   * `generatedAt` alone is no change), and a layer that did not change keeps its objects, so the
   * page can leave its section alone. The promise resolves with the complete report, or with the
   * last one when the producer stops before every layer is ready, or is up to date. It rejects when reports
   * stop coming: what arrived until then was passed to `onUpdate`. `onCollection` receives what
   * becomes of the reading of the visitor's browser, and everything sent about it.
   */
  loadReport(
    onUpdate: (report: VisitorReport) => void,
    signal: AbortSignal,
    onCollection?: (state: Collection) => void,
  ): Promise<VisitorReport>;
  /**
   * Ends the reading of the visitor's browser for good: nothing about it is sent from then on.
   * `deleteResults` does it too, before anything else.
   */
  stopCollecting?(): void;
  /**
   * Opts in to, or out of, the research dataset. Default: not contributing, and the visit's data is
   * kept for at most an hour; contributing keeps it 30 days. Opting out withdraws every
   * contribution of the visitor: this session's and those of earlier visits.
   */
  setContribution(contribute: boolean): Promise<StorageState>;
  /**
   * Deletes everything kept about this session, including a contribution and a re-visit test, and
   * every earlier contribution of the visitor. The session ends with it: from then on the calls
   * that need it fail with `not-found`, until a new visit (a page load) opens a new session.
   */
  deleteResults(): Promise<StorageState>;
  /** Keeps the current fingerprint for a short time so that a second visit can be compared. */
  startRevisitTest(): Promise<RevisitTest>;
  /** Compares the current visit with the fingerprint saved by `startRevisitTest`. */
  checkRevisit(testId: string): Promise<RevisitResult>;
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
    /** The server's Retry-After, in milliseconds (a 429 or 503). */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}
