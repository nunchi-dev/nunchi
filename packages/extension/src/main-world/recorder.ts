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
import { bare, ignoreRejection, stackAnchor, takeFailures, type Win } from './hooks.ts';
import { P } from './pristine.ts';
import { append, SafeMap, SafeSet, sliceOf, toJson } from './safe.ts';

export interface Transport {
  /**
   * Sends one batch, as JSON. False when it could neither be sent nor held for later; its events
   * are then counted as lost.
   */
  send(json: string): boolean;
  /** Tries again to deliver what is held. */
  retry(): void;
}

export interface RecorderOptions {
  transport: Transport;
  /** Record every network request (Radar). The extension records only local targets and requests from fingerprinting scripts. */
  emitAllRequests: boolean;
  /**
   * Report what a script does even when another script of the document did the same before
   * (Radar, which names the scripts). The extension reports it once per document.
   */
  everyScript?: boolean;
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
  // Two for a context that has a snapshot.
  'audio.output': 240,
  'net.request': 200,
  'canvas.readback': 60,
});
const DEFAULT_BUDGET = 50;
/** Those with `everyScript`, where several scripts that probe fonts share them. */
const EVERY_SCRIPT_BUDGETS: Partial<Record<EventKind, number>> = bare({ 'font.family': 2000 });
const MAX_EVENTS_PER_DOCUMENT = 5000;
const STACK_FRAMES_KEPT = 4;
/** Room left in a batch for the document reference, the suppressed counts and the JSON framing. */
const BATCH_OVERHEAD_CHARS = 64_000;

export class Recorder {
  readonly docId: string;
  readonly emitAllRequests: boolean;
  readonly everyScript: boolean;
  /** Scripts that made fingerprinting calls in this document. */
  readonly fingerprintScripts: Set<string> = new SafeSet<string>();
  /** Font families already reported, `via|family` (with `everyScript`, and the script's URL). */
  readonly fontFamilies: Set<string> = new SafeSet<string>();

  private readonly win: Win;
  private readonly transport: Transport;
  private readonly flushDelayMs: number;
  private readonly selfUrls: string[];
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => boolean;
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
  /** When `beforeOpen` last made the queue go out early, for calls of each kind. */
  private openFlushAt = Number.NEGATIVE_INFINITY;
  private parsedFlushAt = Number.NEGATIVE_INFINITY;
  private readonly addListener: (type: string, listener: (event: Event) => void) => void;
  /** Only the browser's own pagehide: the document goes away, or into the back/forward cache. */
  private readonly onPagehide = (event: Event) => {
    if (event.isTrusted) this.flush();
  };

  constructor(win: Win, options: RecorderOptions) {
    this.win = win;
    this.transport = options.transport;
    this.emitAllRequests = options.emitAllRequests;
    this.everyScript = options.everyScript === true;
    this.flushDelayMs = options.flushDelayMs ?? 200;
    const performance = win.performance;
    const performanceNow = performance.now;
    this.now = () => P.apply(performanceNow, performance, []) as number;
    this.setTimer = timerOf(win);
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
   * round). So the listener is added again after such a call (see instrument/documents.ts) and
   * whenever something is recorded; adding the same listener again is a no-op otherwise.
   */
  armPagehide(): void {
    this.addListener('pagehide', this.onPagehide);
  }

  /**
   * Called before a page reopens a document, which erases the listeners: sends what was recorded,
   * at most once per flush delay. The relay forwards a limited number of batches per second, so a
   * page that reopens documents in a loop must not become a batch per call. Writes that the parser
   * probably runs (`parsed`) have a limit of their own.
   */
  beforeOpen(parsed = false): void {
    if (this.queue.length === 0) return;
    const now = this.now();
    if (now - (parsed ? this.parsedFlushAt : this.openFlushAt) < this.flushDelayMs) return;
    if (parsed) this.parsedFlushAt = now;
    else this.openFlushAt = now;
    this.flush();
  }

  /** Records the event only when `keep` accepts the attributed script; it then uses the budget. */
  recordIf(
    kind: EventKind,
    api: string,
    data: Record<string, unknown>,
    keep: (script: ScriptRef | undefined) => boolean,
  ): void {
    const event = this.create(kind, api, data);
    this.attribute(event, false);
    if (!keep(event.script) || !this.take(kind, api)) return;
    this.push(event);
  }

  /**
   * Sends the queued events in batches that stay within the validator's limits (events per batch
   * and characters), so nothing is cut on the way. Events too large for any batch are counted.
   *
   * `ownTask` says that this is a scheduled flush, on a stack of its own. Any other runs on top of
   * the page's calls, where little of the stack may be left: an event that cannot be read there
   * waits for the next scheduled flush, and counts as unreadable only when it fails there too
   * (review finding extension-docs-r5-3).
   */
  flush(ownTask = false): void {
    // Any other flush leaves the scheduled one pending: a new one for each would add up to more
    // batches than the relay forwards (review finding extension-docs-r5-1).
    if (ownTask) this.flushScheduled = false;
    this.armPagehide();
    this.lost += takeFailures();
    if (this.queue.length === 0 && !this.hasSuppressed && this.lost === 0) {
      // Nothing new, but a relay that missed a delivery may take it now.
      this.transport.retry();
      return;
    }
    const queue = this.queue;
    let dropped = this.lost;
    let doc: string;
    let counts: string | undefined;
    let chunks: string[][];
    /** What stays queued. */
    let rest: ObserverEvent[] = [];
    // Nothing changes until the first batch is out: at the end of the stack any call here can
    // fail, and then everything is still queued.
    try {
      doc = toJson(
        bare({
          id: this.docId,
          url: sliceOf(`${this.win.location.href}`, 0, BATCH_LIMITS.maxUrlLength),
          top: isTop(this.win),
        }),
      );
      counts = this.hasSuppressed ? toJson(this.suppressed) : undefined;
      const split = chunkEvents(queue);
      chunks = split.chunks;
      dropped += split.tooLarge;
      if (ownTask) dropped += split.unread.length;
      else rest = split.unread;
      if (rest.length > 0) this.schedule();
    } catch {
      if (ownTask) {
        this.lost += queue.length;
        this.queue = rest;
      } else this.schedule();
      return;
    }
    if (chunks.length === 0 && counts === undefined && dropped === 0) return;
    for (let i = 0; i < chunks.length || i === 0; i++) {
      const events = i < chunks.length ? (chunks[i] as string[]) : [];
      let sent = false;
      try {
        const json =
          i === 0 ? batchJson(doc, events, counts, dropped) : batchJson(doc, events, undefined, 0);
        sent = this.transport.send(json);
      } catch {
        if (i === 0 && !ownTask) return;
        // A failed send loses this batch only.
      }
      if (i === 0) {
        this.queue = rest;
        this.lost = 0;
        this.suppressed = bare({});
        this.hasSuppressed = false;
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
    const own = this.everyScript ? EVERY_SCRIPT_BUDGETS[kind] : undefined;
    return (
      this.total >= MAX_EVENTS_PER_DOCUMENT || used >= (own ?? BUDGETS[kind] ?? DEFAULT_BUDGET)
    );
  }

  /** Counts a call that is not recorded. */
  suppress(kind: EventKind, api: string): void {
    const key = `${kind} ${api}`;
    this.suppressed[key] = (this.suppressed[key] ?? 0) + 1;
    this.hasSuppressed = true;
    this.armPagehide();
    this.schedule();
  }

  private take(kind: EventKind, api: string): boolean {
    const key = `${kind} ${api}`;
    if (this.exhausted(kind, api)) {
      this.suppress(kind, api);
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
    this.flushScheduled = this.setTimer(() => this.flush(true), this.flushDelayMs);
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
 * alone exceeds the validator's limit is left out and counted (`tooLarge`), and so is one that
 * cannot be read now (`unread`): something on it belongs to the page and threw, or the stack is
 * nearly used up.
 */
export function chunkEvents(events: readonly ObserverEvent[]): {
  chunks: string[][];
  tooLarge: number;
  unread: ObserverEvent[];
} {
  const maxChars = BATCH_LIMITS.maxBatchChars - BATCH_OVERHEAD_CHARS;
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  let tooLarge = 0;
  const unread: ObserverEvent[] = [];
  // Indexed loops: the page may have replaced array methods and iterators by now.
  for (let i = 0; i < events.length; i++) {
    const event = events[i] as ObserverEvent;
    let json: string;
    let dataChars: number;
    try {
      json = toJson(event);
      dataChars = toJson(event.data).length;
    } catch {
      append(unread, event);
      continue;
    }
    const size = json.length + 1;
    if (size > maxChars || dataChars > BATCH_LIMITS.maxEventDataChars) {
      tooLarge += 1;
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
  return bare({ chunks, tooLarge, unread });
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
 * without tasks gets a timer. Returns whether the callback was scheduled; never throws.
 */
function timerOf(win: Win): (fn: () => void, ms: number) => boolean {
  const scheduler = (win as unknown as { scheduler?: { postTask?: unknown } }).scheduler;
  const postTask = scheduler?.postTask;
  if (typeof postTask === 'function') {
    return (fn, ms) => {
      try {
        const task = P.apply(postTask as (...args: unknown[]) => unknown, scheduler, [
          fn,
          bare({ delay: ms }),
        ]);
        // A task that throws rejects its promise.
        ignoreRejection(task);
        return true;
      } catch {
        return false;
      }
    };
  }
  const setTimeout = win.setTimeout;
  return (fn, ms) => {
    try {
      P.apply(setTimeout, win, [fn, ms]);
      return true;
    } catch {
      return false;
    }
  };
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
