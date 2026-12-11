import { type CollectPayload, PAYLOAD_LIMITS, type PayloadBlob } from './payload.js';
import { MAX_ATTEMPTS, type PendingStore } from './pending.js';
import { COLLECTION_CREDENTIALS, type FetchLike } from './plan.js';
import { readProp } from './read.js';
import { utf8 } from './sha256.js';
import type { CollectedBlob } from './types.js';
import { toWire } from './wire.js';

// Transport (plan §7.4, docs/specs/collect-payload.md): JSON, gzip-compressed with
// CompressionStream when available, `POST /collect` with fetch (keepalive while the body fits the
// 64 KiB keepalive quota) and `navigator.sendBeacon` on pagehide while unacknowledged. sendBeacon
// cannot set headers, so beacon URLs carry `encoding=gzip` for compressed bodies and
// `transport=beacon`.

/** Bodies up to this size use `keepalive` (browsers cap in-flight keepalive bodies at 64 KiB). */
export const KEEPALIVE_MAX_BYTES = 60 * 1024;
const RETRY_DELAYS_MS = [1000, 3000];
/**
 * The longest `Retry-After` of a 429 or 503 that a page waits for before it sends a payload again
 * (docs/specs/collect-payload.md, "Answer"). After a longer one the page sends it no more, by a
 * beacon either: a later page of the tab does once the time is over, if the tab keeps it.
 */
export const MAX_RETRY_AFTER_MS = 60_000;
/**
 * A collect request that has not answered by then counts as a network failure and is retried. An
 * unbounded fetch would hold the follow-up payloads of the page. The limit grows with the body,
 * so a large payload on a slow uplink still arrives: FETCH_TIMEOUT_MS plus FETCH_MS_PER_KIB per
 * KiB (an uplink of 8 KiB/s), at most FETCH_TIMEOUT_MAX_MS. The lease heartbeat keeps the
 * cross-tab lock meanwhile.
 */
export const FETCH_TIMEOUT_MS = 10_000;
const FETCH_MS_PER_KIB = 125;
const FETCH_TIMEOUT_MAX_MS = 120_000;

/** The time limit of a collect request with a body of `bytes`. */
export function fetchTimeoutFor(bytes: number): number {
  return Math.min(
    FETCH_TIMEOUT_MS + Math.ceil(bytes / 1024) * FETCH_MS_PER_KIB,
    FETCH_TIMEOUT_MAX_MS,
  );
}

export class PayloadTooLargeError extends RangeError {
  override name = 'PayloadTooLargeError';
}

export interface EncodedBody {
  readonly bytes: Uint8Array;
  readonly gzip: boolean;
}

type CompressionStreamCtor = new (format: 'gzip') => TransformStream<Uint8Array, Uint8Array>;

async function gzip(bytes: Uint8Array, Stream: CompressionStreamCtor): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new Stream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Serialises a payload; compresses it when CompressionStream exists, unless `compress` is false. */
export async function encodeBody(
  payload: CollectPayload,
  scope: object = globalThis,
  compress = true,
): Promise<EncodedBody> {
  const json = utf8(JSON.stringify(toWire(payload)));
  if (json.byteLength > PAYLOAD_LIMITS.maxBodyBytes) {
    throw new PayloadTooLargeError(`payload of ${json.byteLength} bytes exceeds the 16 MiB limit`);
  }
  const Stream = readProp(scope, 'CompressionStream') as CompressionStreamCtor | undefined;
  let body: EncodedBody = { bytes: json, gzip: false };
  if (compress && typeof Stream === 'function') {
    try {
      body = { bytes: await gzip(json, Stream), gzip: true };
    } catch {
      // A broken CompressionStream: send the plain body.
    }
  }
  if (body.bytes.byteLength > PAYLOAD_LIMITS.maxCompressedBodyBytes) {
    throw new PayloadTooLargeError(
      `request body of ${body.bytes.byteLength} bytes exceeds the 4 MiB limit`,
    );
  }
  return body;
}

/** Base64 of bytes, with `Uint8Array#toBase64` where available. */
export function toBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Inline payload blobs (`encoding: base64`); refs are the content's SHA-256. */
export function toPayloadBlobs(blobs: readonly CollectedBlob[]): PayloadBlob[] {
  return blobs.map((blob) => ({
    ref: blob.sha256,
    mediaType: blob.mediaType,
    sha256: blob.sha256,
    bytes: blob.data.byteLength,
    encoding: 'base64',
    data: toBase64(blob.data),
  }));
}

/** Absolute URL of `path` under the ingest `endpoint`, e.g. `/nunchi` + `collect`. */
export function endpointUrl(
  endpoint: string,
  path: string,
  scope: object = globalThis,
  params: Record<string, string> = {},
): string {
  const base = String(readProp(readProp(scope, 'location'), 'href') ?? 'http://localhost/');
  const root = new URL(endpoint.endsWith('/') ? endpoint : `${endpoint}/`, base);
  const url = new URL(path, root);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

export interface Ack {
  /** The server stored the payload or already had it. */
  readonly ok: boolean;
  readonly status: number;
  readonly duplicate: boolean;
  /** Network errors, 429 and 5xx can be retried with the same payloadId. */
  readonly retryable: boolean;
  /** Nonce for this page's next payload, when the server issues one. */
  readonly nonce?: string;
  /** The stable id of an error answer (problem details `code`), such as `session-full`. */
  readonly code?: string;
  /** How long a 429 or 503 asks to wait before the payload is sent again (`Retry-After`). */
  readonly retryAfterMs?: number;
}

/**
 * The payload's session holds its maximum of payloads and refuses every further one
 * (docs/specs/collect-payload.md, "Limits"): the payload has to go to a new session.
 */
export function isSessionFull(ack: Ack | null): boolean {
  return ack?.status === 413 && ack.code === 'session-full';
}

/** The `Retry-After` of a 429 or 503, which the API gives in seconds. */
function retryAfterMs(response: Response): number | undefined {
  if (response.status !== 429 && response.status !== 503) return undefined;
  // Readable across origins only when the API exposes it; without it the fixed delays apply.
  const value = response.headers.get('Retry-After');
  return value !== null && /^[0-9]+$/.test(value) ? Number(value) * 1000 : undefined;
}

export async function sendWithFetch(
  fetchFn: FetchLike,
  url: string,
  body: EncodedBody,
  timeoutMs: number = fetchTimeoutFor(body.bytes.byteLength),
): Promise<Ack> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (body.gzip) headers['Content-Encoding'] = 'gzip';
    const response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: body.bytes as BodyInit,
      keepalive: body.bytes.byteLength <= KEEPALIVE_MAX_BYTES,
      credentials: COLLECTION_CREDENTIALS,
      signal: controller.signal,
    });
    let parsed: { status?: unknown; nonce?: unknown; code?: unknown } = {};
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      // Bodies are informative only.
    }
    const nonce = typeof parsed.nonce === 'string' ? parsed.nonce : undefined;
    const code = !response.ok && typeof parsed.code === 'string' ? parsed.code : undefined;
    const retryAfter = retryAfterMs(response);
    return {
      ok: response.ok,
      status: response.status,
      duplicate: response.ok && parsed.status === 'duplicate',
      retryable: !response.ok && (response.status === 429 || response.status >= 500),
      ...(nonce ? { nonce } : {}),
      ...(code ? { code } : {}),
      ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
    };
  } catch {
    return { ok: false, status: 0, duplicate: false, retryable: true };
  } finally {
    clearTimeout(timer);
  }
}

/** `navigator.sendBeacon`; false when unavailable or refused (quota, size). */
export function sendWithBeacon(scope: object, url: string, body: EncodedBody): boolean {
  const navigator = readProp(scope, 'navigator');
  const sendBeacon = readProp(navigator, 'sendBeacon');
  if (typeof sendBeacon !== 'function') return false;
  try {
    const blob = new Blob([body.bytes as BlobPart], { type: 'application/json' });
    return (sendBeacon as (u: string, d: Blob) => boolean).call(navigator, url, blob) === true;
  } catch {
    return false;
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const stop = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', stop, { once: true });
  });
}

export interface SenderOptions {
  readonly scope: object;
  readonly endpoint: string;
  readonly fetch: FetchLike | undefined;
  /** Holds the payload (without `attempt`; every send stamps its own) and its send count. */
  readonly pending: PendingStore;
  /** Whether to gzip the body (default true). */
  readonly compress?: boolean;
  readonly retryDelaysMs?: readonly number[];
  readonly fetchTimeoutMs?: number;
  /** Once it aborts, the payload is dropped: no retry, no beacon, and the tab keeps it no more. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Sends one payload until the server acknowledges it: fetch with retries, and sendBeacon on
 * pagehide while unacknowledged. Every send reuses the same payloadId with the next attempt.
 * `prepare` arms the pagehide beacon with a payload before it is sent, so a page that unloads
 * while the payload is still being assembled does not lose it. A payload id carries one body
 * (docs/specs/dedup.md, layer 3): once `send` is called or a beacon went out, the body is fixed.
 * A `413 session-full` answer acknowledges nothing: the payload stays kept, marked for a new
 * session, and no beacon goes to the full session.
 */
export class PayloadSender {
  #acked = false;
  /** The session answered `session-full`: nothing more goes to it. */
  #refused = false;
  /** The server asked to wait longer than a page does: the payload is a later page's. */
  #deferred = false;
  #beaconed = false;
  /** `send` was called or a beacon went out: the body under this payload id no longer changes. */
  #fixed = false;
  #beacon: { body: EncodedBody; attempt: number } | null = null;
  #listening = false;
  readonly #onPageHide = () => this.flushWithBeacon();

  constructor(private readonly options: SenderOptions) {
    const { signal } = options;
    if (signal?.aborted) this.#settle();
    else signal?.addEventListener('abort', () => this.#settle(), { once: true });
  }

  get acknowledged(): boolean {
    return this.#acked;
  }

  /** This page sends the payload no more; only a later page may, if the tab keeps it. */
  get deferred(): boolean {
    return this.#deferred;
  }

  /** A beacon went out: the payload may have reached the server, and its nonce with it. */
  get beaconed(): boolean {
    return this.#beaconed;
  }

  /**
   * Arms the pagehide beacon with `payload` (kept under the same payload id) without sending it.
   * Called again with newer snapshots of the same payload until the body is fixed; later snapshots
   * are dropped, since the server keeps the first body it receives under an id. A snapshot replaces
   * the kept payload and the armed beacon together, once it is encoded. Resolves whether
   * `payload` is now the body under this payload id.
   */
  async prepare(payload?: Parameters<PendingStore['update']>[0]): Promise<boolean> {
    if (this.#acked || this.#refused) return false;
    this.#listen();
    const attempt = this.options.pending.load().attempt + 1;
    if (!payload) {
      await this.#prepareBeacon(attempt);
      return true;
    }
    if (this.#fixed || attempt > MAX_ATTEMPTS) return false;
    let body: EncodedBody;
    try {
      body = await encodeBody(
        { ...payload, payloadId: this.options.pending.payloadId, attempt } as CollectPayload,
        this.options.scope,
        this.options.compress !== false,
      );
    } catch {
      return false;
    }
    // A send went out while the snapshot was encoded: it carried the previous body, which stays.
    if (this.#fixed || this.#acked) return false;
    this.options.pending.update(payload);
    this.#beacon = { body, attempt };
    return true;
  }

  /**
   * Sends with fetch, retrying retryable failures after a while, and after the `Retry-After` of a
   * 429 or 503; resolves with the last answer.
   */
  async send(): Promise<Ack | null> {
    if (this.options.signal?.aborted) return null;
    this.#fixed = true;
    this.#listen();
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    let last: Ack | null = null;
    for (let i = 0; i <= delays.length && !this.#acked; i++) {
      const attempt = this.options.pending.nextAttempt();
      if (attempt === null) break;
      const body = await this.#encode(attempt);
      await this.#prepareBeacon(attempt + 1);
      if (!this.options.fetch || this.options.signal?.aborted) break;
      last = await sendWithFetch(
        this.options.fetch,
        endpointUrl(this.options.endpoint, 'collect', this.options.scope),
        body,
        this.options.fetchTimeoutMs,
      );
      if (this.options.signal?.aborted) return last;
      if (isSessionFull(last)) {
        this.#refuse();
        return last;
      }
      if (last.ok || !last.retryable) {
        this.#settle();
        return last;
      }
      const retryAfter = last.retryAfterMs ?? 0;
      if (retryAfter > 0) this.options.pending.holdUntil(Date.now() + retryAfter);
      if (retryAfter > MAX_RETRY_AFTER_MS) {
        this.#defer();
        break;
      }
      const delay = delays[i];
      if (delay === undefined) break;
      await wait(Math.max(delay, retryAfter), this.options.signal);
    }
    return last;
  }

  /** Sends the pre-encoded body with sendBeacon if the payload is still unacknowledged. */
  flushWithBeacon(): boolean {
    if (this.#acked || this.#refused || !this.#beacon) return false;
    if (this.options.pending.notBefore > Date.now()) return false;
    const { body, attempt } = this.#beacon;
    const params: Record<string, string> = { transport: 'beacon' };
    if (body.gzip) params.encoding = 'gzip';
    const url = endpointUrl(this.options.endpoint, 'collect', this.options.scope, params);
    const sent = sendWithBeacon(this.options.scope, url, body);
    if (sent) {
      this.#fixed = true;
      this.options.pending.nextAttempt();
      this.#beacon = null;
      this.#beaconed = true;
      void this.#prepareBeacon(attempt + 1);
    }
    return sent;
  }

  /** Stops beacon fallback without acknowledging (the payload stays pending for a later page). */
  dispose(): void {
    this.#unlisten();
  }

  #encode(attempt: number): Promise<EncodedBody> {
    return encodeBody(
      { ...this.options.pending.payload, attempt } as CollectPayload,
      this.options.scope,
      this.options.compress !== false,
    );
  }

  async #prepareBeacon(attempt: number): Promise<void> {
    if (attempt > MAX_ATTEMPTS || this.#refused || this.#deferred) {
      this.#beacon = null;
      return;
    }
    try {
      const body = await this.#encode(attempt);
      this.#beacon = this.options.signal?.aborted ? null : { body, attempt };
    } catch {
      this.#beacon = null;
    }
  }

  #settle(): void {
    this.#acked = true;
    this.#beacon = null;
    this.options.pending.acknowledge();
    this.#unlisten();
  }

  /** The session is full: keep the payload for a new session, and send nothing more to this one. */
  #refuse(): void {
    this.#refused = true;
    this.#beacon = null;
    this.options.pending.markSessionFull();
    this.#unlisten();
  }

  /** Sends nothing more from this page. */
  #defer(): void {
    this.#deferred = true;
    this.#beacon = null;
    this.#unlisten();
  }

  #listen(): void {
    const add = readProp(this.options.scope, 'addEventListener');
    if (this.#listening || typeof add !== 'function') return;
    (add as typeof addEventListener).call(this.options.scope, 'pagehide', this.#onPageHide);
    this.#listening = true;
  }

  #unlisten(): void {
    const remove = readProp(this.options.scope, 'removeEventListener');
    if (!this.#listening || typeof remove !== 'function') return;
    (remove as typeof removeEventListener).call(this.options.scope, 'pagehide', this.#onPageHide);
    this.#listening = false;
  }
}
