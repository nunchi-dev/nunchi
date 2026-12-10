/**
 * Collects observer events for one document, attributes each to the calling page script and
 * hands batches to a transport. Every API has a budget of individually reported calls; calls
 * beyond it are only counted, which bounds memory, message volume and stack-capture cost.
 *
 * Everything here runs while page scripts run, so it uses nothing the page can change: captured
 * built-ins and the collections of safe.ts, events and batches without a prototype, and own
 * properties only (review finding extension-docs-r3-1). Each event is serialized once and on its
 * own, so one that cannot be read costs itself and nothing else. Events that do not get out are
 * counted, wherever this code can see it, and reported with the next batch.
 */

import { BATCH_LIMITS } from '../core/batch.ts';
import {
  type EventKind,
  OBSERVER_PROTOCOL_VERSION,
  type ObserverEvent,
  type ScriptRef,
} from '../core/events.ts';
import { pageFrames, parseStack, type StackFrame } from '../core/stack.ts';
import {
  bare,
  getterOf,
  observerReport,
  protoOf,
  stackAnchor,
  takeFailures,
  type Win,
} from './hooks.ts';
import { P } from './pristine.ts';
import { append, SafeMap, SafeSet, sliceOf, toJson } from './safe.ts';

export interface Transport {
  /**
   * Sends one batch, as JSON, that carries `events` events. False when it could neither be sent nor
   * held for later; the events are then counted as lost.
   */
  send(json: string, events: number): boolean;
  /** Tries again to deliver what is held. */
  retry?(): void;
  /** The document ends: gives up what is held. Returns how many events that loses. */
  abandon?(): number;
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
/** Losses reported by other documents (`adopt`) that one document passes on. */
const MAX_ADOPTED_LOSS = 100_000;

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
  /** The window that contains this one; a page can replace `window.parent` later. */
  private readonly parent: unknown;
  private readonly persistedOf: (event: unknown) => unknown;
  private queue: ObserverEvent[] = [];
  private suppressed: Record<string, number> = bare({});
  private hasSuppressed = false;
  private flushScheduled = false;
  private seq = 0;
  private lastId = 0;
  private total = 0;
  /** Events recorded but not delivered (too large for a batch, or a failed send), reported next. */
  private lost = 0;
  /** Losses taken over from other documents (`adopt`). */
  private adopted = 0;
  private readonly addListener: (type: string, listener: (event: Event) => void) => void;
  /** Only the browser's own pagehide: the document goes away, or into the back/forward cache. */
  private readonly onPagehide = (event: Event) => {
    if (!event.isTrusted) return;
    this.flush();
    // In the cache, what is held waits for the document's return.
    if (this.persistedOf(event) === true) return;
    // A document that ends never sends what it still holds. The observer of the document that
    // contains it, where it can be reached, counts the loss (review finding extension-docs-r3-2).
    const lost = this.lost + (this.transport.abandon?.() ?? 0);
    this.lost = 0;
    if (lost > 0) this.tellParent(lost);
  };

  constructor(win: Win, options: RecorderOptions) {
    this.win = win;
    this.transport = options.transport;
    this.emitAllRequests = options.emitAllRequests;
    this.flushDelayMs = options.flushDelayMs ?? 200;
    const performance = win.performance;
    const performanceNow = performance.now;
    this.now = () => P.apply(performanceNow, performance, []) as number;
    this.setTimer = timerOf(win);
    this.parent = parentOf(win);
    this.persistedOf = getterOf(protoOf(win, 'PageTransitionEvent'), 'persisted');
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
    if (ownOption(options, 'stack') !== false) {
      this.attribute(event, ownOption(options, 'fingerprinting') === true);
    }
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

  /**
   * Called around `document.open()` and `document.write()`: sends what was recorded while the
   * listeners are still there, or puts them back (review finding extension-docs-2, fourth round).
   */
  settle(): void {
    if (this.queue.length > 0 || this.lost > 0) this.flush();
    else this.armPagehide();
  }

  /**
   * What the observers of other documents call through the mark on this window (see install.ts):
   * with a count, the events one of them lost when it ended, which this document's next batch
   * reports; with anything else, `settle`. The page can call it too: it can only raise the count,
   * within a bound, or flush early.
   */
  adopt(lost: unknown): void {
    if (typeof lost !== 'number' || !P.isFinite(lost) || lost <= 0) {
      this.settle();
      return;
    }
    const count = P.min(P.floor(lost), MAX_EVENTS_PER_DOCUMENT, MAX_ADOPTED_LOSS - this.adopted);
    if (count <= 0) return;
    this.adopted += count;
    this.lost += count;
    // Not now: this may run deep in the stack of whoever removed the other document.
    this.schedule();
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
   * and characters), so nothing is cut on the way. Events too large for any batch, and those that
   * cannot be read, are counted.
   */
  flush(): void {
    this.flushScheduled = false;
    this.armPagehide();
    this.lost += takeFailures();
    if (this.queue.length === 0 && !this.hasSuppressed && this.lost === 0) {
      // Nothing new, but a relay that missed a delivery may take it now.
      this.transport.retry?.();
      return;
    }
    // Taken out before anything else: nothing below can make a later flush send it again, or fail
    // on it again.
    const queue = this.queue;
    const suppressed = this.hasSuppressed ? this.suppressed : undefined;
    let dropped = this.lost;
    this.queue = [];
    this.suppressed = bare({});
    this.hasSuppressed = false;
    this.lost = 0;
    let doc: string;
    let split: { chunks: string[][]; left: number };
    try {
      doc = toJson(
        bare({
          id: this.docId,
          url: sliceOf(`${this.win.location.href}`, 0, BATCH_LIMITS.maxUrlLength),
          top: isTop(this.win),
        }),
      );
      split = chunkEvents(queue);
    } catch {
      this.lost += dropped + queue.length;
      return;
    }
    const chunks = split.chunks;
    dropped += split.left;
    for (let i = 0; i < chunks.length || i === 0; i++) {
      const events = i < chunks.length ? (chunks[i] as string[]) : [];
      const json =
        i === 0
          ? batchJson(
              doc,
              events,
              suppressed === undefined ? undefined : toJson(suppressed),
              dropped,
            )
          : batchJson(doc, events, undefined, 0);
      let sent = false;
      try {
        sent = this.transport.send(json, events.length);
      } catch {
        // A failed send loses this batch only.
      }
      // Lost events are counted in the next batch.
      if (!sent) this.lost += events.length + (i === 0 ? dropped : 0);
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

  private tellParent(lost: number): void {
    try {
      observerReport(this.parent)?.(lost);
    } catch {
      // Not counted anywhere: see the limitations in the README.
    }
  }

  /**
   * The calling page script, from the call stack. The page shapes its own stack (`//# sourceURL`,
   * `Error.prepareStackTrace`) and the methods that parse it, so only text and numbers are taken
   * from the result, and an event without a usable stack is kept without a script.
   */
  private attribute(event: ObserverEvent, fingerprinting: boolean): void {
    try {
      const stack = captureStack();
      if (!stack) return;
      const frames = pageFrames(parseStack(stack), this.selfUrls);
      const first = frames[0];
      const url = first?.url;
      if (!first || typeof url !== 'string') return;
      const script: ScriptRef = bare({ url });
      const line = finite(first.line);
      const col = finite(first.col);
      if (line !== undefined) script.line = line;
      if (col !== undefined) script.col = col;
      const kept: string[] = [];
      for (let i = 0; i < frames.length && i < STACK_FRAMES_KEPT; i++) {
        const text = frameText(frames[i] as StackFrame);
        if (text !== '') append(kept, text);
      }
      event.script = script;
      event.stack = kept;
      if (fingerprinting) this.fingerprintScripts.add(url);
    } catch {
      // Attribution only: the event is recorded either way.
    }
  }
}

/** An option the caller set; one inherited from `Object.prototype`, where the page can put it, is not. */
function ownOption<K extends keyof RecordOptions>(
  options: RecordOptions | undefined,
  key: K,
): RecordOptions[K] | undefined {
  return options !== undefined && P.hasOwn(options, key) ? options[key] : undefined;
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && P.isFinite(value) ? value : undefined;

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** `fn (url:line:col)` without array or string methods the page can replace. */
function frameText(frame: StackFrame): string {
  const url = textOf(frame.url);
  if (url === '') return '';
  let position = url;
  const line = finite(frame.line);
  const col = finite(frame.col);
  if (line !== undefined) position += `:${line}`;
  if (col !== undefined) position += `:${col}`;
  const fn = textOf(frame.fn);
  return fn !== '' ? `${fn} (${position})` : position;
}

/** A batch as JSON, from parts that are JSON already. */
function batchJson(
  doc: string,
  events: readonly string[],
  suppressed: string | undefined,
  dropped: number,
): string {
  let json = `{"v":${OBSERVER_PROTOCOL_VERSION},"doc":${doc},"events":[`;
  for (let i = 0; i < events.length; i++)
    json += i > 0 ? `,${events[i] as string}` : (events[i] as string);
  json += ']';
  if (suppressed !== undefined) json += `,"suppressed":${suppressed}`;
  if (dropped > 0) json += `,"dropped":${dropped}`;
  return `${json}}`;
}

/**
 * Serializes events and splits them into batches of at most `maxEventsPerBatch` events and about
 * `maxBatchChars` characters of JSON. Each event is serialized once, on its own: one whose data
 * alone exceeds the validator's limit, or that cannot be read, is left out and counted (`left`).
 */
export function chunkEvents(events: readonly ObserverEvent[]): {
  chunks: string[][];
  left: number;
} {
  const maxChars = BATCH_LIMITS.maxBatchChars - BATCH_OVERHEAD_CHARS;
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  let left = 0;
  // Indexed loops: the page may have replaced array methods and iterators by now.
  for (let i = 0; i < events.length; i++) {
    let json: string | undefined;
    let dataChars = 0;
    try {
      const event = events[i] as ObserverEvent;
      json = toJson(event);
      dataChars = toJson(event.data).length;
    } catch {
      // Something on it belongs to the page and threw.
    }
    const size = (json?.length ?? 0) + 1;
    if (json === undefined || size > maxChars || dataChars > BATCH_LIMITS.maxEventDataChars) {
      left += 1;
      continue;
    }
    if (current.length >= BATCH_LIMITS.maxEventsPerBatch || chars + size > maxChars) {
      append(chunks, current);
      current = [];
      chars = 0;
    }
    append(current, json);
    chars += size;
  }
  if (current.length > 0) append(chunks, current);
  return bare({ chunks, left });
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

/**
 * Delayed callbacks the page cannot cancel: timer ids are shared by every script of a document,
 * so its `clearTimeout` reaches the observer's timers too, but not a scheduled task. A browser
 * without tasks gets a timer.
 */
function timerOf(win: Win): (fn: () => void, ms: number) => void {
  const scheduler = (win as unknown as { scheduler?: { postTask?: unknown } }).scheduler;
  const postTask = scheduler?.postTask;
  if (typeof postTask === 'function') {
    return (fn, ms) => {
      const task = P.apply(postTask as (...args: unknown[]) => unknown, scheduler, [
        fn,
        bare({ delay: ms }),
      ]);
      // A task that throws rejects its promise.
      if (typeof task === 'object' && task !== null) {
        P.apply(P.promiseThen, task, [undefined, () => {}]);
      }
    };
  }
  const setTimeout = win.setTimeout;
  return (fn, ms) => {
    P.apply(setTimeout, win, [fn, ms]);
  };
}

function isTop(win: Win): boolean {
  try {
    return win.top === win;
  } catch {
    return false;
  }
}

/** The window that contains `win`; undefined for a top-level one. */
function parentOf(win: Win): unknown {
  try {
    return win.parent === win ? undefined : win.parent;
  } catch {
    return undefined;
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
