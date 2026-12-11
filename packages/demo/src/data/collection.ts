// What this page reads from the visitor's browser and sends, in the form the page shows it.

/** The session that `POST /session` opened for this page (docs/specs/server-api.md). */
export interface PageSession {
  readonly sid: string;
  /** Proves this page's first payload. */
  readonly nonce: string;
  /** Full sessions that this one replaced: what the tab kept for them may still move here. */
  readonly replaced: readonly string[];
}

/**
 * How far the browser-side run is, or what came of it:
 * - `idle`: nothing was read or sent yet;
 * - `collecting`: values are being read and sent;
 * - `waiting`: the server asked to wait until `retryAt` before they are sent again;
 * - `sent`: the server confirmed them;
 * - `known`: the server had them from earlier in this visit, and confirmed a short record;
 * - `declined`: the server asked for no values (a rate limit);
 * - `other-tab`: another tab of the visit sent them, or this one before it was reloaded;
 * - `unconfirmed`: no answer came; the tab may send them again;
 * - `refused`: the server did not take them;
 * - `stopped`: the visit ended, or its deletion was asked for, before the server confirmed them;
 * - `failed`: they could not be read;
 * - `sample`: generated data, of which nothing is sent.
 */
export type CollectionPhase =
  | 'idle'
  | 'collecting'
  | 'waiting'
  | 'sent'
  | 'known'
  | 'declined'
  | 'other-tab'
  | 'unconfirmed'
  | 'refused'
  | 'stopped'
  | 'failed'
  | 'sample';

/** One thing that this page sent about the browser, and the server's answer to it. */
export interface SentMessage {
  readonly id: string;
  /**
   * `plan`: the summary that asks which values are due; `payload`: the values; `probes`: the test
   * connections that the plan asked for, once they were made.
   */
  readonly kind: 'plan' | 'payload' | 'probes';
  /** The JSON text exactly as it was sent, before compression; of probes, a list of them. */
  readonly json: string;
  /** The size of the text in bytes. */
  readonly bytes: number;
  /** How many measurements a payload holds, or how many probes there were; null for a plan. */
  readonly count: number | null;
  /** `none`: no answer came. null: probes are not answered, only observed. */
  readonly answer: 'pending' | 'accepted' | 'refused' | 'none' | null;
}

export interface Collection {
  readonly phase: CollectionPhase;
  /** For `waiting`: when the page sends again (ISO time). */
  readonly retryAt: string | null;
  readonly sent: readonly SentMessage[];
}

export const NOT_COLLECTED: Collection = { phase: 'idle', retryAt: null, sent: [] };

/**
 * Reads the visitor's browser and sends what it read. `onChange` hears of every step. Resolves when
 * the run is over. Once `signal` aborts, nothing more is sent, also after the run is over.
 */
export type CollectHook = (
  session: PageSession,
  run: { readonly signal: AbortSignal; readonly onChange: (state: Collection) => void },
) => Promise<void>;
