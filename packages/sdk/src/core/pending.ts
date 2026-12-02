import { readProp } from './read.js';
import { uuidv7 } from './uuid.js';

/** The schema caps `attempt` at 10; a payload is abandoned after that. */
export const MAX_ATTEMPTS = 10;

export interface PendingPayload {
  readonly payloadId: string;
  /** Sends made so far (the next send uses `attempt + 1`). */
  readonly attempt: number;
  readonly createdAt: number;
}

interface StorageLike {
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

/**
 * Keeps the `payloadId` and `attempt` of an unacknowledged payload in `sessionStorage`
 * (docs/specs/dedup.md, layer 3), so that a retry after a reload reuses the id and ingest stores
 * the payload once. `kind` separates the page run's main payload from follow-up payloads.
 */
export class PendingStore {
  readonly #key: string;
  readonly #storage: StorageLike | null;
  #memory: PendingPayload | null = null;

  constructor(
    scope: object,
    sid: string,
    kind: string,
    private readonly now: () => number = Date.now,
  ) {
    this.#key = `nunchi:pending:${sid}:${kind}`;
    this.#storage = sessionStorageOf(scope);
  }

  load(): PendingPayload | null {
    if (this.#storage) {
      try {
        const value = JSON.parse(
          this.#storage.getItem(this.#key) ?? 'null',
        ) as PendingPayload | null;
        if (typeof value?.payloadId === 'string' && typeof value.attempt === 'number') return value;
      } catch {
        // Corrupt or blocked: fall back to memory.
      }
    }
    return this.#memory;
  }

  /** Reuses the unacknowledged payload of this tab (a retry after reload) or starts a new one. */
  begin(): PendingPayload {
    const existing = this.load();
    if (existing && existing.attempt < MAX_ATTEMPTS) return existing;
    const created = { payloadId: uuidv7(this.now()), attempt: 0, createdAt: this.now() };
    this.#save(created);
    return created;
  }

  /** Records one more send and returns its attempt number, or `null` once attempts run out. */
  nextAttempt(): number | null {
    const current = this.load() ?? this.begin();
    if (current.attempt >= MAX_ATTEMPTS) return null;
    const next = { ...current, attempt: current.attempt + 1 };
    this.#save(next);
    return next.attempt;
  }

  /** The server stored the payload (or knew it already): forget it. */
  acknowledge(): void {
    this.#memory = null;
    try {
      this.#storage?.removeItem(this.#key);
    } catch {
      // Nothing else to do.
    }
  }

  #save(value: PendingPayload): void {
    this.#memory = value;
    try {
      this.#storage?.setItem(this.#key, JSON.stringify(value));
    } catch {
      // Quota or blocked storage: the in-memory copy still covers this page.
    }
  }
}
