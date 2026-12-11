import type { CollectPayload } from './payload.js';
import { readProp } from './read.js';
import { uuidv7 } from './uuid.js';

/** The schema caps `attempt` at 10; a payload is abandoned after that. */
export const MAX_ATTEMPTS = 10;

/** Pages that may ask in vain for a new session for a payload whose session is full. */
export const MAX_MOVE_TRIES = 3;

/**
 * A payload kept for a full session moves to the session that replaced it only within the visit
 * retention, an hour after it was collected; an older one is dropped (review sdk-core-r4-1).
 */
export const MAX_MOVE_AGE_MS = 60 * 60 * 1000;

/**
 * Largest payload (JSON characters) kept for a resend from a later page. sessionStorage quotas are
 * a few MiB per origin and shared with the host page, so larger payloads are not kept: their
 * pagehide beacon is the last chance.
 */
export const MAX_KEPT_PAYLOAD_CHARS = 256 * 1024;

/**
 * The most payloads, and their size together (JSON characters), that one tab keeps. Payloads held
 * back for a long `Retry-After` use up no attempts, so every page of that time could add one
 * (review sdk-core-r6-1). A payload over either limit is not kept, as one that is too large.
 */
export const MAX_KEPT_PAYLOADS = 16;
export const MAX_KEPT_TOTAL_CHARS = 1024 * 1024;

/** A payload as it is sent, without the per-send `attempt`. */
export type PendingBody = Omit<CollectPayload, 'attempt'>;

export interface PendingPayload {
  readonly payloadId: string;
  /** Sends made so far (the next send uses `attempt + 1`). */
  readonly attempt: number;
  readonly createdAt: number;
  /** The payload exactly as sent, so that a later page can resend it unchanged. */
  readonly payload?: PendingBody;
  /** main, interaction or consent. */
  readonly kind?: string;
  /**
   * Its session answered `413 session-full`: the payload goes to a new session, under a new
   * payload id and with that session's nonce, instead of to its own session again.
   */
  readonly sessionFull?: boolean;
  /** A copy already moved to a new session: it is not moved a second time. */
  readonly moved?: boolean;
  /** Pages that asked for a new session for it; the entry is dropped after `MAX_MOVE_TRIES`. */
  readonly moveTries?: number;
  /** `Date.now()` until which the server does not want it again (`Retry-After`). */
  readonly notBefore?: number;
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

const PREFIX = 'nunchi:pending:';
/** `nunchi:pending:<sid>:<kind>:<payloadId>`; entries written before `kind` was kept name it here. */
const KIND_OF_KEY = /^nunchi:pending:.+:([^:]+):[^:]+$/;

function prefix(sid: string, kind: string): string {
  return `${PREFIX}${sid}:${kind}:`;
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
  /** Forgotten for good: whatever a sender that still runs records, nothing is kept again. */
  #gone = false;

  private constructor(storage: StorageLike | null, key: string, entry: PendingPayload) {
    this.#storage = storage;
    this.#key = key;
    this.#memory = entry;
  }

  /**
   * Starts a new payload of `kind` (main, interaction, consent) under a new payload id. `moved`
   * marks the copy of a payload that a full session refused; its `payloadId` derives from the
   * original's.
   */
  static start(
    scope: object,
    sid: string,
    kind: string,
    payload: Omit<PendingBody, 'payloadId'>,
    options: {
      readonly now?: () => number;
      readonly moved?: boolean;
      readonly payloadId?: string;
    } = {},
  ): PendingStore {
    const now = options.now ?? Date.now;
    const payloadId = options.payloadId ?? uuidv7(now());
    const entry: PendingPayload = {
      payloadId,
      attempt: 0,
      createdAt: now(),
      payload: { ...payload, payloadId } as PendingBody,
      kind,
      ...(options.moved ? { moved: true } : {}),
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
   * payload exactly as it was sent, whatever their session: a page may run in a newer session than
   * the payloads it finds (a full session was replaced). Entries without their payload are
   * dropped: they cannot be resent unchanged. Payloads still held back (`notBefore`) are handed
   * out too: the visitor may have withdrawn the consent they need.
   */
  static left(scope: object): PendingStore[] {
    const storage = sessionStorageOf(scope);
    if (!storage) return [];
    const found: PendingStore[] = [];
    try {
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(PREFIX)) keys.push(key);
      }
      for (const key of keys) {
        const entry = parse(storage.getItem(key));
        if (!entry || live.has(entry.payloadId)) continue;
        if (
          !entry.payload ||
          entry.attempt >= MAX_ATTEMPTS ||
          (entry.moveTries ?? 0) >= MAX_MOVE_TRIES
        ) {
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

  /** main, interaction or consent. */
  get kind(): string {
    return this.#memory.kind ?? KIND_OF_KEY.exec(this.#key)?.[1] ?? 'main';
  }

  /** Its session answered `413 session-full`: it goes to a new session instead. */
  get sessionFull(): boolean {
    return this.#memory.sessionFull === true;
  }

  /** A copy already moved to a new session once. */
  get moved(): boolean {
    return this.#memory.moved === true;
  }

  /** When the payload was collected (`Date.now()` milliseconds). */
  get createdAt(): number {
    return this.#memory.createdAt;
  }

  /**
   * Whether the tab keeps the payload in `sessionStorage`, so that a later page can send it. A
   * payload over `MAX_KEPT_PAYLOAD_CHARS`, or any payload while the storage is unavailable, lives
   * only in this page.
   */
  get kept(): boolean {
    try {
      return this.#storage !== null && this.#storage.getItem(this.#key) !== null;
    } catch {
      return false;
    }
  }

  /** Records that the payload's session is full; the entry stays until a new session takes it. */
  markSessionFull(): void {
    this.#save({ ...this.#memory, sessionFull: true });
  }

  /** No page sends the payload before this time (`Date.now()` milliseconds). */
  get notBefore(): number {
    return this.#memory.notBefore ?? 0;
  }

  /** The server asked to wait until then before it gets the payload again. */
  holdUntil(notBefore: number): void {
    this.#save({ ...this.#memory, notBefore });
  }

  /** Records one more request for a new session for this payload. */
  countMoveTry(): void {
    this.#save({ ...this.#memory, moveTries: (this.#memory.moveTries ?? 0) + 1 });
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
    this.#gone = true;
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

  /**
   * This page stops sending (attempts used up, no new session for a full one, or held back by the
   * server): a later page, or a repeated run of this one, may still send the payload.
   */
  release(): void {
    live.delete(this.payloadId);
  }

  #save(value: PendingPayload): void {
    this.#memory = value;
    if (!this.#storage || this.#gone) return;
    try {
      const json = JSON.stringify(value);
      // Too large to keep without crowding the host page's own sessionStorage.
      if (this.#fits(json)) this.#storage.setItem(this.#key, json);
      else this.#storage.removeItem(this.#key);
    } catch {
      // Quota or blocked storage: the in-memory copy still covers this page.
    }
  }

  /** Whether the tab has room to keep `json` beside the payloads it keeps already. */
  #fits(json: string): boolean {
    if (!this.#storage || json.length > MAX_KEPT_PAYLOAD_CHARS) return false;
    let count = 1;
    let chars = json.length;
    for (let i = 0; i < this.#storage.length; i++) {
      const key = this.#storage.key(i);
      if (!key?.startsWith(PREFIX) || key === this.#key) continue;
      count += 1;
      chars += this.#storage.getItem(key)?.length ?? 0;
    }
    return count <= MAX_KEPT_PAYLOADS && chars <= MAX_KEPT_TOTAL_CHARS;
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
