import type { FetchLike } from './plan.js';

/** The answer of `POST /session`: the page's session and the nonce of its first payload. */
export interface SessionAnswer {
  readonly sid: string;
  readonly nonce: string;
}

export const SESSION_TIMEOUT_MS = 3000;

export interface SessionRequestOptions {
  /** `<endpoint>/session`. */
  readonly url: string;
  readonly fetch: FetchLike | undefined;
  readonly timeoutMs?: number;
}

/**
 * Asks the collection API for the page's session: `POST /session` without a body, identified by
 * the session cookie. The server resumes the cookie's session, or starts a new one when there is
 * none or when it is full (docs/specs/collect-payload.md, "Limits"). Resolves `null` when no
 * session comes back in time.
 */
export async function requestSession(
  options: SessionRequestOptions,
): Promise<SessionAnswer | null> {
  if (!options.fetch) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? SESSION_TIMEOUT_MS);
  try {
    const response = await options.fetch(options.url, {
      method: 'POST',
      credentials: 'same-origin',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const answer = (await response.json()) as { sid?: unknown; nonce?: unknown } | null;
    return typeof answer?.sid === 'string' && typeof answer.nonce === 'string'
      ? { sid: answer.sid, nonce: answer.nonce }
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
