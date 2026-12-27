import {
  type CollectOutcome,
  collect,
  collectors,
  type FetchLike,
  networkCollectors,
  PendingStore,
  type ProbeReport,
} from '@nunchi/sdk';
import type {
  CollectHook,
  Collection,
  CollectionPhase,
  PageSession,
  SentMessage,
} from '../data/collection.js';
import { SESSION_TURN_MS } from '../data/live-source.js';
import { inTurn } from '../data/turn.js';

// Runs @nunchi/sdk on the page, for the session the page opened. The page promises its visitor:
//
// - nothing above consent tier T1 (T2 needs interaction, T3 permissions, T4 is research mode): the
//   SDK skips those collectors, and its interaction phase is off;
// - everything that is sent about the browser can be seen: the SDK sends through `watched` below,
//   which keeps the text of each request, and tells which probes of the plan it ran;
// - nothing is sent any more once the visitor asks to delete the visit, or it has ended: `signal`.

/** The SDK leaves a longer wait to a later page of the tab (its MAX_RETRY_AFTER_MS). */
const LONGEST_WAIT_S = 60;

export interface SdkCollectOptions {
  readonly apiBase: string;
  /** Injectable for tests; the defaults are the SDK and the page's fetch. */
  readonly run?: typeof collect;
  readonly fetch?: FetchLike;
}

function phaseOf(outcome: CollectOutcome): CollectionPhase {
  switch (outcome.status) {
    case 'sent':
      return outcome.mode === 'heartbeat' ? 'known' : 'sent';
    case 'skipped':
      return outcome.error ? 'failed' : 'declined';
    case 'follower':
      // What became of the other tab's run, or of this one's before a reload.
      if (outcome.mode === 'none') return 'declined';
      return outcome.mode === 'heartbeat' ? 'known' : 'other-tab';
    case 'unacknowledged':
      return 'unconfirmed';
    case 'lost':
      return 'refused';
    case 'stopped':
      return 'stopped';
    case 'failed':
      return 'failed';
  }
}

const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength;

/** The text of a request body, decompressed when the SDK compressed it. */
async function bodyText(init: RequestInit | undefined): Promise<string> {
  const body = init?.body;
  if (typeof body === 'string') return body;
  if (!(body instanceof Uint8Array)) return '';
  const compressed = new Headers(init?.headers).get('content-encoding') === 'gzip';
  const stream = new Blob([body as BlobPart]).stream();
  const plain = compressed ? stream.pipeThrough(new DecompressionStream('gzip')) : stream;
  return new Response(plain).text();
}

/** A request as the page shows it; null when its text cannot be read. */
async function messageOf(
  kind: 'plan' | 'payload',
  fallbackId: string,
  init: RequestInit | undefined,
): Promise<Omit<SentMessage, 'answer'> | null> {
  try {
    const json = await bodyText(init);
    const body = JSON.parse(json) as { payloadId?: unknown; signals?: unknown };
    return {
      // A retry sends the same payload again.
      id: typeof body.payloadId === 'string' ? body.payloadId : fallbackId,
      kind,
      json,
      bytes: bytesOf(json),
      count: Array.isArray(body.signals) ? body.signals.length : null,
    };
  } catch {
    return null;
  }
}

/** The connections that a plan's probes made, which tell the server something too. */
function probesMessage(id: string, probes: ProbeReport): SentMessage | null {
  const made = Object.entries(probes).filter(([, urls]) => urls && urls.length > 0);
  if (made.length === 0) return null;
  const json = JSON.stringify(Object.fromEntries(made));
  const count = made.flatMap(([, urls]) => urls).length;
  return { id, kind: 'probes', json, bytes: bytesOf(json), count, answer: null };
}

/**
 * The markup that the plan's CSS probe stylesheet measures (`cp/<nonce>/<version>/s.css`); null
 * when the page has none of that version. The SDK puts it on the page while it is measured.
 */
export async function cssProbeMarkup(stylesheetUrl: string): Promise<string | null> {
  const { CATALOG_V1, CATALOG_V2, embedMarkup, generate } = await import('@nunchi/css-probes');
  const version = new URL(stylesheetUrl).pathname.split('/').at(-2);
  const catalog = [CATALOG_V1, CATALOG_V2].find((c) => version === String(c.version));
  return catalog ? embedMarkup(generate(catalog).html, stylesheetUrl) : null;
}

/**
 * Drops what earlier pages of this tab could not deliver, unless it is this visit's: the visit it
 * belongs to was deleted or is over, so the server would not take it, and it must not be sent.
 */
function dropOtherVisits(session: PageSession): void {
  for (const kept of PendingStore.left(globalThis)) {
    const { sid } = kept.payload;
    if (sid === session.sid || session.replaced.includes(sid)) kept.release();
    else kept.discard();
  }
}

/** Forgets what the SDK keeps about the visit in this browser, once the visit is deleted. */
export function forgetVisit(): void {
  for (const name of ['sessionStorage', 'localStorage'] as const) {
    try {
      const storage = globalThis[name];
      const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
      for (const key of keys) if (key?.startsWith('nunchi:')) storage.removeItem(key);
    } catch {
      // The browser blocks the storage: nothing is kept there.
    }
  }
}

/** The page's collector: runs the SDK against the API at `apiBase`. */
export function sdkCollect({ apiBase, run = collect, ...options }: SdkCollectOptions): CollectHook {
  return async (session, { signal, onChange }) => {
    const send: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    let state: Collection = { phase: 'collecting', retryAt: null, sent: [] };
    const change = (patch: Partial<Collection>) => {
      state = { ...state, ...patch };
      onChange(state);
    };
    const record = (message: SentMessage) => {
      const known = state.sent.some(({ id }) => id === message.id);
      change({
        sent: known
          ? state.sent.map((other) => (other.id === message.id ? message : other))
          : [...state.sent, message],
      });
    };

    let requests = 0;
    const watched: FetchLike = async (input, init) => {
      const step = new URL(input).pathname.split('/').at(-1);
      // The SDK asks for a new session when a payload finds its own full: like the page's, one tab
      // at a time.
      if (step === 'session') {
        return inTurn(() => send(input, init), {
          waitMs: SESSION_TURN_MS,
          late: () => Promise.reject(new TypeError('another tab did not finish')),
          signals: [init?.signal],
        });
      }
      if (step !== 'plan' && step !== 'collect') return send(input, init);
      requests += 1;
      const id = `${session.sid}/request-${requests}`;
      const message = messageOf(step === 'plan' ? 'plan' : 'payload', id, init);
      const answered = (answer: SentMessage['answer']) =>
        void message.then((sent) => sent && record({ ...sent, answer }));
      answered('pending');
      if (state.phase === 'waiting') change({ phase: 'collecting', retryAt: null });
      let response: Response;
      try {
        response = await send(input, init);
      } catch (error) {
        answered('none');
        throw error;
      }
      answered(response.ok ? 'accepted' : 'refused');
      if (step === 'collect' && (response.status === 429 || response.status === 503)) {
        const seconds = Number(response.headers.get('retry-after'));
        if (seconds > 0 && seconds <= LONGEST_WAIT_S) {
          const retryAt = new Date(Date.now() + seconds * 1000).toISOString();
          change({ phase: 'waiting', retryAt });
        }
      }
      return response;
    };

    change({});
    dropOtherVisits(session);
    const outcome = await run({
      endpoint: apiBase,
      sid: session.sid,
      nonce: session.nonce,
      consentTier: 'T1',
      interaction: false,
      collectors: [...collectors, ...networkCollectors],
      cssProbeMarkup,
      onProbes: (probes) => {
        const made = probesMessage(`${session.sid}/probes`, probes);
        if (made) record(made);
      },
      fetch: watched,
      signal,
    });
    change({ phase: phaseOf(outcome), retryAt: null });
  };
}
