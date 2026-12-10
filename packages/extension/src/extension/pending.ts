/**
 * Local requests that `webRequest` reported before their document announced itself, kept until it
 * does. Pure functions; the background owns each tab's queue and keeps it in `storage.session`, so
 * a restart of the background while a page prerenders (it stops after about 30 s without events)
 * does not lose them (review findings extension-docs-1 and extension-docs-r2-3, third round).
 */

/**
 * Requests from a document that has not announced itself yet wait this long for it: the preload
 * scanner fetches resources in the markup before the document's content scripts run.
 */
export const PENDING_REQUEST_MS = 10_000;
/**
 * Requests of a prerendering page wait for the page to be shown, which can take minutes. The
 * browser does not make them again when it shows the page.
 */
export const PRERENDER_REQUEST_MS = 300_000;
/** Requests of each kind (prerendering or not) held per tab, so neither pushes out the other. */
export const MAX_PENDING_REQUESTS = 100;

export interface Held {
  /** Browser id (Chromium `documentId`) of the document the request belongs to. */
  documentId: string | undefined;
  timeStamp: number;
  /** Made while its page was prerendering. */
  prerender: boolean;
}

/** A local request seen by webRequest, kept until its document belongs to a page. */
export interface LocalRequest extends Held {
  url: string;
  method: string;
  target: string;
  type: string;
  frameId: number;
  documentUrl: string | undefined;
}

const waitsUntil = (request: Held): number =>
  request.timeStamp + (request.prerender ? PRERENDER_REQUEST_MS : PENDING_REQUEST_MS);

/** The queue with `request` added, if there is room, and without the requests that expired. */
export function holdRequest<T extends Held>(waiting: readonly T[], request: T, now: number): T[] {
  const kept = waiting.filter((r) => now < waitsUntil(r));
  const alike = kept.filter((r) => r.prerender === request.prerender).length;
  if (alike < MAX_PENDING_REQUESTS) kept.push(request);
  return kept;
}

/**
 * Splits the queue when a document announces itself: its own requests, whatever their age (a
 * document id names one document), and the others that have not expired.
 */
export function takeRequests<T extends Held>(
  waiting: readonly T[],
  documentId: string,
  now: number,
): { mine: T[]; rest: T[] } {
  return {
    mine: waiting.filter((r) => r.documentId === documentId),
    rest: waiting.filter((r) => r.documentId !== documentId && now < waitsUntil(r)),
  };
}

/** A tab's held requests as stored before a restart of the background: valid and not expired. */
export function restoreRequests(raw: unknown, now: number): LocalRequest[] {
  if (!Array.isArray(raw)) return [];
  const restored: LocalRequest[] = [];
  for (const value of raw) {
    if (typeof value !== 'object' || value === null) continue;
    const r = value as Record<string, unknown>;
    if (
      typeof r.url !== 'string' ||
      typeof r.method !== 'string' ||
      typeof r.target !== 'string' ||
      typeof r.type !== 'string' ||
      typeof r.frameId !== 'number' ||
      typeof r.timeStamp !== 'number' ||
      typeof r.prerender !== 'boolean' ||
      (r.documentId !== undefined && typeof r.documentId !== 'string') ||
      (r.documentUrl !== undefined && typeof r.documentUrl !== 'string')
    ) {
      continue;
    }
    const request: LocalRequest = {
      documentId: r.documentId as string | undefined,
      timeStamp: r.timeStamp,
      prerender: r.prerender,
      url: r.url,
      method: r.method,
      target: r.target,
      type: r.type,
      frameId: r.frameId,
      documentUrl: r.documentUrl as string | undefined,
    };
    if (now < waitsUntil(request)) restored.push(request);
  }
  return restored;
}
