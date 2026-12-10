import { collectors } from '../collectors/index.js';
import { currentEnvironment } from '../core/environment.js';
import { toSignalError } from '../core/errors.js';
import { runCollectors } from '../core/runner.js';
import type { ExecContext, RunReport, SignalError, SignalId, Tier } from '../core/types.js';

// Message protocol between the page and the contexts it runs collectors in (dedicated, shared and
// service workers, the sandboxed iframe). The page sends one request and gets one report back.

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

export function isRunRequest(value: unknown): value is RunRequest {
  const request = value as Partial<RunRequest> | null;
  return (
    request?.type === 'nunchi:run' &&
    typeof request.id === 'string' &&
    typeof request.consentTier === 'string' &&
    Array.isArray(request.ids)
  );
}

/** Runs the requested collectors in the current global scope and answers with its report. */
export async function answer(request: RunRequest, context: ExecContext): Promise<RunResponse> {
  try {
    const selected = collectors.filter((collector) => request.ids.includes(collector.id));
    const report = await runCollectors(selected, {
      env: currentEnvironment(globalThis),
      context,
      consentTier: request.consentTier,
      grantedPermissions: request.grantedPermissions,
    });
    return { type: 'nunchi:report', id: request.id, report };
  } catch (error) {
    return { type: 'nunchi:error', id: request.id, error: toSignalError(error) };
  }
}
