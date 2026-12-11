// The page's nonces (docs/specs/collect-payload.md, "Answer"). A payload consumes its nonce, and
// the answer to a stored payload carries the nonce for the page's next payload. The payloads of a
// page (main run, interaction phase, consent phase) therefore go out one after another, each with
// the nonce the previous answer handed over. Without an unused nonce no payload is sent: ingest
// answers a consumed nonce with 409 and the payload would be lost. The chain also knows the page's
// session: a payload that found its session full moves the page to the session the server started
// instead, and the page's later payloads follow it there. And it knows the page's main run, whose
// plan and environment the consent phase belongs to.

export interface NonceStep<T> {
  readonly value: T;
  /**
   * The unused nonce for the next payload: the answer's, the task's own when it sent nothing, or
   * `null` when its nonce may have been consumed and no new one came back.
   */
  readonly next: string | null;
  /** The session the page moved to, when the task's payload found the old one full. */
  readonly sid?: string;
}

/** The main run of a page, as its follow-up payloads name it. */
export interface MainRunContext {
  readonly envDigest: string;
  /** Absent when the run got no plan. */
  readonly planId?: string;
}

export class NonceChain {
  /**
   * The page's last main run that sent a payload; without one, the run that had nothing to send, or
   * the one of another tab that this page waited for. The consent phase sends its `planId` and `envDigest`, whatever the environment is by then
   * (docs/specs/collect-payload.md, "Answer"). `null` before any.
   */
  mainRun: MainRunContext | null = null;
  #sid: string;
  #current: string | null;
  #tail: Promise<unknown> = Promise.resolve();
  /** Tasks queued or running: each may still hand over a nonce. */
  #pending = 0;

  constructor(sid: string, nonce: string) {
    this.#sid = sid;
    this.#current = nonce;
  }

  /** The page's session: the one it was given, or the one a full session made it move to. */
  get sid(): string {
    return this.#sid;
  }

  /** The unused nonce, `null` while a payload holds it or when none is left. */
  get current(): string | null {
    return this.#current;
  }

  /** No unused nonce is left, and no queued or running payload can hand one over. */
  get exhausted(): boolean {
    return this.#current === null && this.#pending === 0;
  }

  /**
   * Runs `task` with the unused nonce and the page's session once every earlier payload of the
   * page is done. Resolves `null` without running the task when no unused nonce is left.
   */
  run<T>(
    task: (nonce: string, sid: string) => Promise<NonceStep<T>>,
  ): Promise<{ value: T } | null> {
    this.#pending += 1;
    const result = this.#tail.then(async () => {
      try {
        const nonce = this.#current;
        if (nonce === null) return null;
        this.#current = null;
        try {
          const { value, next, sid } = await task(nonce, this.#sid);
          this.#current = next;
          if (sid !== undefined) this.#sid = sid;
          return { value };
        } catch (error) {
          // Whether the nonce reached the server is unknown: it is not used again.
          this.#current = null;
          throw error;
        }
      } finally {
        this.#pending -= 1;
      }
    });
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

const chains = new Map<string, NonceChain>();

/**
 * The chain of the page that was given `nonce` for session `sid`. The SDK's entry points take the
 * page's options, so they meet in the same chain; a new page nonce (from `POST /session`) starts a
 * new chain.
 */
export function nonceChain(sid: string, nonce: string): NonceChain {
  const key = `${sid}\n${nonce}`;
  let chain = chains.get(key);
  if (!chain) {
    chain = new NonceChain(sid, nonce);
    chains.set(key, chain);
  }
  return chain;
}

/** The error a skipped payload reports when the page has no unused nonce left. */
export function nonceUnavailable(kind: string): { name: string; message: string } {
  return {
    name: 'NonceUnavailable',
    message: `no unused nonce for the ${kind} payload: the page's nonce went out with an earlier payload, or may have, and no answer brought the next one`,
  };
}
