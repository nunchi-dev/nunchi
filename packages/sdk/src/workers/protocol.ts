import { collectors as registeredCollectors } from '../collectors/index.js';
import { BlobSink } from '../core/blobs.js';
import { currentEnvironment } from '../core/environment.js';
import { toSignalError } from '../core/errors.js';
import { partition, type RunOptions, runCollector, runCollectors } from '../core/runner.js';
import type {
  CollectedBlob,
  Collector,
  ExecContext,
  RunReport,
  SignalError,
  SignalId,
  SignalResult,
  SkippedCollector,
  Tier,
} from '../core/types.js';

// Message protocol between the page and the contexts it runs collectors in (dedicated, shared and
// service workers, the sandboxed iframe). The page sends one request and gets one report back. A
// worker, which runs many collectors, also posts each result as soon as it has it: a page that
// stops waiting keeps what has arrived (nunchi-dev/nunchi#59).

export interface RunRequest {
  readonly type: 'nunchi:run';
  readonly id: string;
  readonly consentTier: Tier;
  readonly grantedPermissions: readonly string[];
  /** Collectors to run in this context. */
  readonly ids: readonly SignalId[];
}

export type RunResponse =
  | { readonly type: 'nunchi:report'; readonly id: string; readonly report: RunReport }
  | { readonly type: 'nunchi:error'; readonly id: string; readonly error: SignalError };

/** What a worker posts before its report, which then holds only what it has not posted yet. */
export type RunProgress =
  | {
      readonly type: 'nunchi:skipped';
      readonly id: string;
      readonly skipped: readonly SkippedCollector[];
    }
  | {
      readonly type: 'nunchi:result';
      readonly id: string;
      readonly result: SignalResult;
      /** The blobs the result refers to. */
      readonly blobs: readonly CollectedBlob[];
    };

export type Post = (progress: RunProgress) => void;

export function isRunRequest(value: unknown): value is RunRequest {
  const request = value as Partial<RunRequest> | null;
  return (
    request?.type === 'nunchi:run' &&
    typeof request.id === 'string' &&
    typeof request.consentTier === 'string' &&
    Array.isArray(request.ids)
  );
}

/**
 * Runs the requested collectors in the current global scope and answers with its report. With
 * `post`, every result is posted as soon as it is there.
 */
export async function answer(
  request: RunRequest,
  context: ExecContext,
  post?: Post,
  collectors: readonly Collector[] = registeredCollectors,
): Promise<RunResponse> {
  try {
    const selected = collectors.filter((collector) => request.ids.includes(collector.id));
    const options: RunOptions = {
      env: currentEnvironment(globalThis),
      context,
      consentTier: request.consentTier,
      grantedPermissions: request.grantedPermissions,
    };
    const report = post
      ? await postResults(request.id, selected, options, post)
      : await runCollectors(selected, options);
    return { type: 'nunchi:report', id: request.id, report };
  } catch (error) {
    return { type: 'nunchi:error', id: request.id, error: toSignalError(error) };
  }
}

async function postResults(
  id: string,
  collectors: readonly Collector[],
  options: RunOptions,
  post: Post,
): Promise<RunReport> {
  const blobs = new BlobSink();
  const { eligible, skipped } = partition(collectors, options);
  // First, so that a page that stops waiting does not take a skipped collector for a slow one.
  post({ type: 'nunchi:skipped', id, skipped });
  await Promise.all(
    eligible.map(async (collector) => {
      const result = await runCollector(collector, { ...options, blobs });
      post({ type: 'nunchi:result', id, result, blobs: blobs.list(result.blobRefs ?? []) });
    }),
  );
  return { results: [], skipped, blobs: [] };
}
