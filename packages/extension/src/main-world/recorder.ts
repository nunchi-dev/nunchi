/**
 * Collects observer events for one document, attributes each to the calling page script and
 * hands batches to a transport. Every API has a budget of individually reported calls; calls
 * beyond it are only counted, which bounds memory, message volume and stack-capture cost.
 *
 * Everything here runs while page scripts run, so it uses nothing the page can change: captured
 * built-ins and the collections of safe.ts, events and batches without a prototype (review finding
 * extension-docs-r3-1).
 */

import { BATCH_LIMITS } from '../core/batch.ts';
import {
  type DocRef,
  type EventKind,
  OBSERVER_PROTOCOL_VERSION,
  type ObserverBatch,
  type ObserverEvent,
  type ScriptRef,
} from '../core/events.ts';
import { pageFrames, parseStack, type StackFrame } from '../core/stack.ts';
import { bare, stackAnchor, type Win } from './hooks.ts';
import { P } from './pristine.ts';
import { append, SafeMap, SafeSet, sliceOf, toJson } from './safe.ts';

export interface Transport {
  /** False when the batch could not be sent or held; its events are then counted as lost. */
  send(batch: ObserverBatch): boolean;
}

export interface RecorderOptions {
  transport: Transport;
  /** Record every network request (Radar). The extension records only local targets and requests from fingerprinting scripts. */
  emitAllRequests: boolean;
  flushDelayMs?: number;
}

export interface RecordOptions {
  /** Capture the call stack (default true). */
  stack?: boolean;
  /** Remember the calling script as a fingerprinting script (for upload attribution). */
  fingerprinting?: boolean;
}

/** Individually reported calls per `kind api`. No prototype: a kind not listed reads undefined. */
const BUDGETS: Partial<Record<EventKind, number>> = bare({
  'font.family': 400,
  'audio.graph': 120,
  'net.request': 200,
  'canvas.readback': 60,
});
const DEFAULT_BUDGET = 50;
const MAX_EVENTS_PER_DOCUMENT = 5000;
const STACK_FRAMES_KEPT = 4;
/** Room left in a batch for the document reference, the suppressed counts and the JSON framing. */
const BATCH_OVERHEAD_CHARS = 64_000;

export class Recorder {
  readonly docId: string;
  readonly emitAllRequests: boolean;
  /** Scripts that made fingerprinting calls in this document. */
  readonly fingerprintScripts: Set<string> = new SafeSet<string>();
  /** Font families already reported, `via|family`. */
  readonly fontFamilies: Set<string> = new SafeSet<string>();

  private readonly win: Win;
  private readonly transport: Transport;
  private readonly flushDelayMs: number;
  private readonly selfUrls: string[];
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => void;
  private readonly used: Map<string, number> = new SafeMap<string, number>();
  private queue: ObserverEvent[] = [];
  private suppressed: Record<string, number> = bare({});
  private hasSuppressed = false;
  private flushScheduled = false;
  private seq = 0;
  private lastId = 0;
  private total = 0;
  /** Events recorded but not delivered (too large for a batch, or a failed send), reported next. */
  private lost = 0;
  private readonly addListener: (type: string, listener: (event: Event) => void) => void;
  /** Only the browser's own pagehide: the document is going away. */
  private readonly onPagehide = (event: Event) => {
    if (event.isTrusted) this.flush();
  };

  constructor(win: Win, options: RecorderOptions) {
    this.win = win;
    this.transport = options.transport;
    this.emitAllRequests = options.emitAllRequests;
    this.flushDelayMs = options.flushDelayMs ?? 200;
    const performance = win.performance;
    const performanceNow = performance.now;
    this.now = () => P.apply(performanceNow, performance, []) as number;
    const setTimeout = win.setTimeout;
    this.setTimer = (fn, ms) => {
      P.apply(setTimeout, win, [fn, ms]);
    };
    this.docId = randomId(win);
    const self = ownScriptUrl();
    this.selfUrls = self ? [self] : [];
    const addEventListener = win.addEventListener;
    this.addListener = (type, listener) => P.apply(addEventListener, win, [type, listener, true]);
    this.addListener('pagehide', this.onPagehide);
  }

  nextId(): number {
    this.lastId += 1;
    return this.lastId;
  }

  /** Milliseconds since the document's time origin, on the clock events are stamped with. */
  clock(): number {
    return this.now();
  }

  later(ms: number, fn: () => void): void {
    this.setTimer(() => {
      try {
        fn();
      } catch {
        // Ignored: observation must never disturb the page.
      }
    }, ms);
  }

  record(
    kind: EventKind,
    api: string,
    data: Record<string, unknown>,
    options?: RecordOptions,
  ): void {
    if (!this.take(kind, api)) return;
    const event = this.create(kind, api, data);
    if (options?.stack !== false) this.attribute(event, options?.fingerprinting === true);
    this.push(event);
  }

  /**
   * `document.open()` erases the window's listeners, the pagehide flush included, and a document
   * can be reopened and then removed within one task (review finding extension-docs-2, third
   * round). So the listener is added again whenever something is recorded; adding the same
   * listener again is a no-op otherwise.
   */
  private armPagehide(): void {
    this.addListener('pagehide', this.onPagehide);
  }

  /** Records the event only when `keep` accepts the attributed script. */
  recordIf(
    kind: EventKind,
    api: string,
    data: Record<string, unknown>,
    keep: (script: ScriptRef | undefined) => boolean,
  ): void {
    if (this.exhausted(kind, api)) return;
    const event = this.create(kind, api, data);
    this.attribute(event, false);
    if (!keep(event.script) || !this.take(kind, api)) return;
    this.push(event);
  }

  /**
   * Sends the queued events in batches that stay within the validator's limits (events per batch
   * and characters), so nothing is cut on the way. Events too large for any batch are counted.
   */
  flush(): void {
    this.flushScheduled = false;
    this.armPagehide();
    if (this.queue.length === 0 && !this.hasSuppressed && this.lost === 0) return;
    const doc: DocRef = bare({
      id: this.docId,
      url: sliceOf(`${this.win.location.href}`, 0, BATCH_LIMITS.maxUrlLength),
      top: isTop(this.win),
    });
    const split = chunkEvents(this.queue);
    const chunks = split.chunks;
    const tooLarge = split.tooLarge;
    const first: ObserverBatch = bare({
      v: OBSERVER_PROTOCOL_VERSION,
      doc,
      events: chunks[0] ?? [],
    });
    if (this.hasSuppressed) first.suppressed = this.suppressed;
    if (this.lost + tooLarge > 0) first.dropped = this.lost + tooLarge;
    this.queue = [];
    this.suppressed = bare({});
    this.hasSuppressed = false;
    this.lost = 0;
    const batches: ObserverBatch[] = [first];
    for (let i = 1; i < chunks.length; i++) {
      append(
        batches,
        bare({ v: OBSERVER_PROTOCOL_VERSION, doc, events: chunks[i] as ObserverEvent[] }),
      );
    }
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i] as ObserverBatch;
      let sent = false;
      try {
        sent = this.transport.send(batch);
      } catch {
        // A failed send loses this batch only.
      }
      // Lost events are counted in the next batch.
      if (!sent) this.lost += batch.events.length;
    }
  }

  private create(kind: EventKind, api: string, data: Record<string, unknown>): ObserverEvent {
    return bare({ seq: 0, t: P.round(this.now() * 10) / 10, kind, api, data });
  }

  private exhausted(kind: EventKind, api: string): boolean {
    const used = this.used.get(`${kind} ${api}`) ?? 0;
    return this.total >= MAX_EVENTS_PER_DOCUMENT || used >= (BUDGETS[kind] ?? DEFAULT_BUDGET);
  }

  private take(kind: EventKind, api: string): boolean {
    const key = `${kind} ${api}`;
    if (this.exhausted(kind, api)) {
      this.suppressed[key] = (this.suppressed[key] ?? 0) + 1;
      this.hasSuppressed = true;
      this.armPagehide();
      this.schedule();
      return false;
    }
    this.used.set(key, (this.used.get(key) ?? 0) + 1);
    this.total += 1;
    return true;
  }

  private push(event: ObserverEvent): void {
    this.seq += 1;
    event.seq = this.seq;
    append(this.queue, event);
    this.armPagehide();
    this.schedule();
  }

  private schedule(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.setTimer(() => this.flush(), this.flushDelayMs);
  }

  /**
   * The calling page script, from the call stack. The page shapes its own stack (`//# sourceURL`,
   * `Error.prepareStackTrace`) and can break the parsing; then the event is kept without one.
   */
  private attribute(event: ObserverEvent, fingerprinting: boolean): void {
    try {
      const stack = captureStack();
      if (!stack) return;
      const frames = pageFrames(parseStack(stack), this.selfUrls);
      const first = frames[0];
      if (!first) return;
      const script: ScriptRef = bare({ url: `${first.url}` });
      if (first.line !== undefined) script.line = first.line;
      if (first.col !== undefined) script.col = first.col;
      const kept: string[] = [];
      for (let i = 0; i < frames.length && i < STACK_FRAMES_KEPT; i++) {
        append(kept, frameText(frames[i] as StackFrame));
      }
      event.script = script;
      event.stack = kept;
      if (fingerprinting) this.fingerprintScripts.add(script.url);
    } catch {
      // Attribution only: the event is recorded either way.
    }
  }
}

/** `fn (url:line:col)` without array or string methods the page can replace. */
function frameText(frame: StackFrame): string {
  let position = `${frame.url}`;
  if (frame.line !== undefined) position += `:${frame.line}`;
  if (frame.col !== undefined) position += `:${frame.col}`;
  return frame.fn ? `${frame.fn} (${position})` : position;
}

/**
 * Splits events into batches of at most `maxEventsPerBatch` events and about `maxBatchChars`
 * characters of JSON. An event whose data alone exceeds the validator's limit is left out and
 * counted.
 */
export function chunkEvents(events: readonly ObserverEvent[]): {
  chunks: ObserverEvent[][];
  tooLarge: number;
} {
  const maxChars = BATCH_LIMITS.maxBatchChars - BATCH_OVERHEAD_CHARS;
  const chunks: ObserverEvent[][] = [];
  let current: ObserverEvent[] = [];
  let chars = 0;
  let tooLarge = 0;
  // Indexed loops: the page may have replaced array methods and iterators by now.
  for (let i = 0; i < events.length; i++) {
    const event = events[i] as ObserverEvent;
    const size = toJson(event).length + 1;
    const dataSize = toJson(event.data).length;
    if (size > maxChars || dataSize > BATCH_LIMITS.maxEventDataChars) {
      tooLarge += 1;
      continue;
    }
    if (current.length >= BATCH_LIMITS.maxEventsPerBatch || chars + size > maxChars) {
      append(chunks, current);
      current = [];
      chars = 0;
    }
    append(current, event);
    chars += size;
  }
  if (current.length > 0) append(chunks, current);
  return bare({ chunks, tooLarge });
}

function captureStack(): string | undefined {
  try {
    const anchor = stackAnchor();
    if (P.captureStackTrace && anchor) {
      const holder: { stack?: unknown } = bare({});
      P.captureStackTrace(holder, anchor);
      return typeof holder.stack === 'string' ? holder.stack : undefined;
    }
    const stack = new P.Error().stack;
    return typeof stack === 'string' ? stack : undefined;
  } catch {
    return undefined;
  }
}

/** URL of the observer script itself, read from a stack captured while it starts. */
function ownScriptUrl(): string | undefined {
  const stack = new P.Error().stack;
  if (typeof stack !== 'string') return undefined;
  return parseStack(stack)[0]?.url;
}

function isTop(win: Win): boolean {
  try {
    return win.top === win;
  } catch {
    return false;
  }
}

function randomId(win: Win): string {
  const bytes = new Uint8Array(8);
  try {
    win.crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
