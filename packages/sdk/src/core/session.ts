import { COLLECTION_CREDENTIALS, type FetchLike } from './plan.js';
import { wait } from './stop.js';

/** The answer of `POST /session`: the page's session and the nonce of its first payload. */
export interface SessionAnswer {
  readonly sid: string;
  readonly nonce: string;
  /**
   * The full sessions this session replaced (the answer's `replaced`), empty when none: a payload
   * kept for a full session moves only into the session that replaced it.
   */
  readonly replaced: readonly string[];
}

export const SESSION_TIMEOUT_MS = 3000;
/** Delays before the further tries of a payload's move to a new session (three tries in all). */
export const SESSION_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];

export interface SessionRequestOptions {
  /** `<endpoint>/session`. */
  readonly url: string;
  readonly fetch: FetchLike | undefined;
  readonly timeoutMs?: number;
  /** Delays before trying again while no session comes back (default: one try). */
  readonly retryDelaysMs?: readonly number[];
  /** Ends the tries at once. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Asks the collection API for the page's session: `POST /session` without a body, identified by
 * the session cookie. The server resumes the cookie's session, or starts a new one when there is
 * none or when it is full (docs/specs/collect-payload.md, "Limits"). Resolves `null` when no
 * session comes back in time, after the tries `retryDelaysMs` allows.
 */
export async function requestSession(
  options: SessionRequestOptions,
): Promise<SessionAnswer | null> {
  if (!options.fetch) return null;
  const delays = options.retryDelaysMs ?? [];
  for (let i = 0; ; i++) {
    const answer = await requestOnce(options);
    const delay = delays[i];
    if (answer || delay === undefined || options.signal?.aborted) return answer;
    await wait(delay, options.signal);
    if (options.signal?.aborted) return null;
  }
}

async function requestOnce(options: SessionRequestOptions): Promise<SessionAnswer | null> {
  if (!options.fetch) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? SESSION_TIMEOUT_MS);
  try {
    const response = await options.fetch(options.url, {
      method: 'POST',
      credentials: COLLECTION_CREDENTIALS,
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const answer = (await response.json()) as {
      sid?: unknown;
      nonce?: unknown;
      replaced?: unknown;
    } | null;
    if (typeof answer?.sid !== 'string' || typeof answer.nonce !== 'string') return null;
    const replaced = Array.isArray(answer.replaced)
      ? answer.replaced.filter((sid): sid is string => typeof sid === 'string')
      : [];
    return { sid: answer.sid, nonce: answer.nonce, replaced };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
