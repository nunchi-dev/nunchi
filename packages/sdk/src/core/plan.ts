import type { CollectionPlan, PlanRequest } from './payload.js';
import { readProp } from './read.js';
import { wellFormedTree } from './wire.js';

/** Without a plan within this time the SDK collects `full` (docs/specs/dedup.md). */
export const PLAN_TIMEOUT_MS = 1500;

const MODES = new Set(['full', 'delta', 'heartbeat', 'none']);
const REASONS = new Set(['new-browser', 'env-changed', 'stale', 'fresh', 'rate-limited']);
const ID_PATTERN = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;

/** Accepts a plan only when it has the shape of schemas/collection-plan.schema.json. */
export function parsePlan(value: unknown): CollectionPlan | null {
  if (value === null || typeof value !== 'object') return null;
  const plan = value as Record<string, unknown>;
  const planId = plan.planId;
  const collect = plan.collect;
  if (plan.planVersion !== 1) return null;
  if (typeof planId !== 'string' || planId.length < 8 || planId.length > 128) return null;
  if (typeof plan.mode !== 'string' || !MODES.has(plan.mode)) return null;
  if (typeof plan.reason !== 'string' || !REASONS.has(plan.reason)) return null;
  if (!Array.isArray(collect) || collect.length > 512) return null;
  if (!collect.every((id) => typeof id === 'string' && ID_PATTERN.test(id))) return null;
  if (typeof plan.issuedAt !== 'string' || typeof plan.expiresAt !== 'string') return null;
  const lockTtlMs = plan.lockTtlMs;
  if (lockTtlMs !== undefined && (typeof lockTtlMs !== 'number' || !(lockTtlMs >= 100))) {
    return null;
  }
  return value as CollectionPlan;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Credentials of every collection request (`POST /session`, `/plan` and `/collect`). The session
 * cookie (`nunchi_sid`, `SameSite=Lax`) has to travel with them also when the API is served on
 * another origin of the same site, which answers credentialed requests from its allowed origins
 * (docs/specs/demo-api.md, "Cross-origin use"). It keeps the page's session in `POST /session`,
 * gets a `duplicate` answer its follow-up nonce, and lets ingest take a payload whose nonce's
 * probe window has closed. With `same-origin` the browser neither sent it to such an API nor kept
 * the cookie that API's `POST /session` set. `sendBeacon` always sends credentials.
 */
export const COLLECTION_CREDENTIALS: RequestCredentials = 'include';

/** The global `fetch`, bound to its scope (calling it unbound throws in some engines). */
export function defaultFetch(scope: object = globalThis): FetchLike | undefined {
  const fetchFn = readProp(scope, 'fetch');
  if (typeof fetchFn !== 'function') return undefined;
  return (input, init) => (fetchFn as FetchLike).call(scope, input, init);
}

export interface PlanRequestOptions {
  readonly url: string;
  readonly request: PlanRequest;
  readonly fetch: FetchLike | undefined;
  readonly timeoutMs?: number;
}

/**
 * `POST /plan`. Resolves to `null` when no valid plan arrives in time (network error, old
 * server, timeout): the caller then collects `full` without a `planId`.
 */
export async function requestPlan(options: PlanRequestOptions): Promise<CollectionPlan | null> {
  if (!options.fetch) return null;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? PLAN_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  const attempt = (async () => {
    try {
      const response = await options.fetch?.(options.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(wellFormedTree(options.request)),
        credentials: COLLECTION_CREDENTIALS,
        signal: controller.signal,
      });
      if (!response?.ok) return null;
      return parsePlan(await response.json());
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
