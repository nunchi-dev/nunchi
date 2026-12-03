import type { CollectPayload } from './payload.js';
import { readProp } from './read.js';
import { uuidv7 } from './uuid.js';

/** The schema caps `attempt` at 10; a payload is abandoned after that. */
export const MAX_ATTEMPTS = 10;

/**
 * Largest payload (JSON characters) kept for a resend from a later page. sessionStorage quotas are
 * a few MiB per origin and shared with the host page, so larger payloads are not kept: their
 * pagehide beacon is the last chance.
 */
export const MAX_KEPT_PAYLOAD_CHARS = 256 * 1024;

/** A payload as it is sent, without the per-send `attempt`. */
export type PendingBody = Omit<CollectPayload, 'attempt'>;

export interface PendingPayload {
  readonly payloadId: string;
  /** Sends made so far (the next send uses `attempt + 1`). */
  readonly attempt: number;
  readonly createdAt: number;
  /** The payload exactly as sent, so that a later page can resend it unchanged. */
  readonly payload?: PendingBody;
}

interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function sessionStorageOf(scope: object): StorageLike | null {
  try {
    const storage = readProp(scope, 'sessionStorage') as StorageLike | undefined;
    return storage && typeof storage.getItem === 'function' ? storage : null;
  } catch {
    return null;
  }
}

function prefix(sid: string, kind?: string): string {
  return kind === undefined ? `nunchi:pending:${sid}:` : `nunchi:pending:${sid}:${kind}:`;
}

/** Payload ids this page is sending right now; their entries belong to a live sender. */
const live = new Set<string>();

/**
 * Keeps an unacknowledged payload in `sessionStorage` (docs/specs/dedup.md, layer 3): its
 * `payloadId`, its `attempt` count and, when small enough, the payload itself. Every newly
 * collected payload gets a new id; an id is reused only to send the same payload again, by a
 * retry, the pagehide beacon or a later page of the tab (`PendingStore.left`). A re-collected
 * payload is a different payload, and ingest would drop it as a duplicate under an old id.
 */
export class PendingStore {
  readonly #key: string;
  readonly #storage: StorageLike | null;
  #memory: PendingPayload;

  private constructor(storage: StorageLike | null, key: string, entry: PendingPayload) {
    this.#storage = storage;
    this.#key = key;
    this.#memory = entry;
  }

  /** Starts a new payload of `kind` (main, interaction, consent) under a new payload id. */
  static start(
    scope: object,
    sid: string,
    kind: string,
    payload: Omit<PendingBody, 'payloadId'>,
    now: () => number = Date.now,
  ): PendingStore {
    const payloadId = uuidv7(now());
    const entry: PendingPayload = {
      payloadId,
      attempt: 0,
      createdAt: now(),
      payload: { ...payload, payloadId } as PendingBody,
    };
    const store = new PendingStore(
      sessionStorageOf(scope),
      `${prefix(sid, kind)}${payloadId}`,
      entry,
    );
    live.add(payloadId);
    store.#save(entry);
    return store;
  }

  /**
   * Unacknowledged payloads that earlier pages of this tab left behind, oldest first, each with the
   * payload exactly as it was sent. Entries without their payload are dropped: they cannot be
   * resent unchanged.
   */
  static left(scope: object, sid: string): PendingStore[] {
    const storage = sessionStorageOf(scope);
    if (!storage) return [];
    const found: PendingStore[] = [];
    try {
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(prefix(sid))) keys.push(key);
      }
      for (const key of keys) {
        const entry = parse(storage.getItem(key));
        if (!entry || live.has(entry.payloadId)) continue;
        if (!entry.payload || entry.attempt >= MAX_ATTEMPTS) {
          storage.removeItem(key);
          continue;
        }
        found.push(new PendingStore(storage, key, entry));
      }
    } catch {
      return found;
    }
    for (const store of found) live.add(store.payloadId);
    return found.sort((a, b) => a.#memory.createdAt - b.#memory.createdAt);
  }

  get payloadId(): string {
    return this.#memory.payloadId;
  }

  /** The payload as sent, with its payload id. */
  get payload(): PendingBody {
    return this.#memory.payload as PendingBody;
  }

  /** Replaces the payload kept under this id (a newer snapshot of the same interaction phase). */
  update(payload: Omit<PendingBody, 'payloadId'>): void {
    this.#save({
      ...this.#memory,
      payload: { ...payload, payloadId: this.payloadId } as PendingBody,
    });
  }

  load(): PendingPayload {
    return this.#memory;
  }

  /** Records one more send and returns its attempt number, or `null` once attempts run out. */
  nextAttempt(): number | null {
    if (this.#memory.attempt >= MAX_ATTEMPTS) return null;
    const next = { ...this.#memory, attempt: this.#memory.attempt + 1 };
    this.#save(next);
    return next.attempt;
  }

  /** The server stored the payload (or knew it already): forget it. */
  acknowledge(): void {
    live.delete(this.payloadId);
    try {
      this.#storage?.removeItem(this.#key);
    } catch {
      // Nothing else to do.
    }
  }

  /** Forgets the payload without sending it again (consent withdrawn since it was collected). */
  discard(): void {
    this.acknowledge();
  }

  /** This page stops sending (attempts used up): a later page may still resend the payload. */
  release(): void {
    live.delete(this.payloadId);
  }

  #save(value: PendingPayload): void {
    this.#memory = value;
    if (!this.#storage) return;
    try {
      const json = JSON.stringify(value);
      // Too large to keep without crowding the host page's own sessionStorage.
      if (json.length > MAX_KEPT_PAYLOAD_CHARS) this.#storage.removeItem(this.#key);
      else this.#storage.setItem(this.#key, json);
    } catch {
      // Quota or blocked storage: the in-memory copy still covers this page.
    }
  }
}

function parse(json: string | null): PendingPayload | null {
  try {
    const value = JSON.parse(json ?? 'null') as PendingPayload | null;
    return typeof value?.payloadId === 'string' && typeof value.attempt === 'number' ? value : null;
  } catch {
    return null;
  }
}
