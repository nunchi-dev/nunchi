import { readProp } from '../../core/read.js';

// Passive event recorder shared by the behaviour collectors (K1–K5) and hw.pointer (H3). It starts
// when an interaction-phase collector observes the page (T2 consent) and keeps bounded rolling
// windows of numeric rows. Key values are never stored: keystrokes keep timing and a coarse key
// class only. Keyboard events are recorded only when the element being typed into is known and is
// not a secret field (password, one-time code, payment card); everything else is ignored entirely,
// counts included, because even the number of key presses is part of a secret (ADR 0004).

/** Row layouts of the event streams (little-endian float64 rows in the blobs). */
export const POINTER_COLUMNS = [
  't',
  'type',
  'x',
  'y',
  'buttons',
  'movementX',
  'movementY',
  'pointerType',
  'pressure',
  'tiltX',
  'tiltY',
  'width',
  'height',
  'trusted',
  'coalesced',
] as const;
export const WHEEL_COLUMNS = ['t', 'deltaX', 'deltaY', 'deltaZ', 'deltaMode', 'trusted'] as const;
export const KEY_COLUMNS = [
  't',
  'type',
  'keyClass',
  'repeat',
  'location',
  'composing',
  'trusted',
] as const;
export const TOUCH_COLUMNS = [
  't',
  'type',
  'touches',
  'x',
  'y',
  'radiusX',
  'radiusY',
  'force',
  'rotationAngle',
  'trusted',
] as const;

/** pointer row `type`: move, down, up, click, dblclick. */
export const POINTER_TYPES = [
  'pointermove',
  'pointerdown',
  'pointerup',
  'click',
  'dblclick',
] as const;
/** pointer row `pointerType`: index in this list (3 = other). */
export const POINTER_KINDS = ['mouse', 'pen', 'touch'] as const;
/** key row `keyClass`: index in this list. */
export const KEY_CLASSES = [
  'other',
  'letter',
  'digit',
  'space',
  'enter',
  'delete',
  'modifier',
  'navigation',
  'tab',
  'function',
  'escape',
  'punctuation',
  'ime',
  'unidentified',
] as const;
/** touch row `type`: start, move, end, cancel. */
export const TOUCH_TYPES = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;

export const LIMITS = Object.freeze({
  pointer: 3000,
  wheel: 1000,
  key: 1000,
  touch: 2000,
  marks: 200,
});

const PUNCTUATION = new Set([
  'Minus',
  'Equal',
  'BracketLeft',
  'BracketRight',
  'Backslash',
  'Semicolon',
  'Quote',
  'Backquote',
  'Comma',
  'Period',
  'Slash',
  'IntlBackslash',
  'IntlRo',
  'IntlYen',
  'NumpadDecimal',
  'NumpadAdd',
  'NumpadSubtract',
  'NumpadMultiply',
  'NumpadDivide',
]);

/** Coarse class of a physical key; the code itself is never kept. */
export function keyClass(code: string): number {
  const index = (name: (typeof KEY_CLASSES)[number]) => KEY_CLASSES.indexOf(name);
  if (code === '') return index('unidentified');
  if (/^Key[A-Z]$/.test(code)) return index('letter');
  if (/^(Digit|Numpad)\d$/.test(code)) return index('digit');
  if (code === 'Space') return index('space');
  if (code === 'Enter' || code === 'NumpadEnter') return index('enter');
  if (code === 'Backspace' || code === 'Delete') return index('delete');
  if (/^(Shift|Control|Alt|Meta|OS|CapsLock|Fn|NumLock|ScrollLock)/.test(code)) {
    return index('modifier');
  }
  if (/^(Arrow|Home$|End$|PageUp$|PageDown$|Insert$)/.test(code)) return index('navigation');
  if (code === 'Tab') return index('tab');
  if (/^F\d{1,2}$/.test(code)) return index('function');
  if (code === 'Escape') return index('escape');
  if (PUNCTUATION.has(code)) return index('punctuation');
  if (/^(Lang\d|KanaMode|Convert|NonConvert|HangulMode|Hanja)$/.test(code)) return index('ime');
  return index('other');
}

/** A bounded rolling window of rows. */
export class RowBuffer {
  readonly #rows: number[][] = [];
  #dropped = 0;

  constructor(readonly limit: number) {}

  push(row: number[]): void {
    this.#rows.push(row);
    if (this.#rows.length > this.limit) {
      this.#rows.shift();
      this.#dropped += 1;
    }
  }

  get length(): number {
    return this.#rows.length;
  }

  /** Rows dropped from the front of the window. */
  get dropped(): number {
    return this.#dropped;
  }

  rows(): readonly number[][] {
    return this.#rows;
  }

  /** Rows packed as little-endian float64 (row-major). */
  pack(columns: number): Uint8Array {
    const out = new Float64Array(this.#rows.length * columns);
    this.#rows.forEach((row, r) => {
      for (let c = 0; c < columns; c++) out[r * columns + c] = row[c] ?? Number.NaN;
    });
    return new Uint8Array(out.buffer);
  }
}

export interface ActivityCounts {
  trusted: number;
  untrusted: number;
}

const num = (value: unknown, fallback = Number.NaN): number =>
  typeof value === 'number' ? value : fallback;

/** What the key-target check reads from an element (kept structural for the unit tests). */
interface KeyTarget {
  readonly tagName?: unknown;
  readonly localName?: unknown;
  readonly type?: unknown;
  readonly shadowRoot?: unknown;
  readonly nodeType?: unknown;
  getAttribute?(name: string): string | null;
  matches?(selector: string): boolean;
}

/** `autocomplete` tokens of fields whose typing is a secret: passwords, one-time codes, card data. */
const SECRET_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/;

/**
 * Elements that can host a shadow tree (DOM Standard, attachShadow), besides custom elements. A
 * listener on the window sees a key event from inside a closed shadow root with its host as the
 * target, so for these elements the field being typed into may be hidden.
 */
const SHADOW_HOSTS = new Set([
  'article',
  'aside',
  'blockquote',
  'body',
  'div',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'main',
  'nav',
  'p',
  'section',
  'span',
]);

function isSecretField(target: KeyTarget, tag: string): boolean {
  if (tag === 'input' && String(target.type).toLowerCase() === 'password') return true;
  const autocomplete =
    typeof target.getAttribute === 'function' ? target.getAttribute('autocomplete') : null;
  return typeof autocomplete === 'string' && SECRET_AUTOCOMPLETE.test(autocomplete.toLowerCase());
}

/**
 * Fields seen as secret once. They stay excluded while the page lives, also for a recorder that
 * starts after another was forgotten.
 */
const secretFields = new WeakSet<object>();

/**
 * Whether a keyboard or composition event may be recorded. `event.target` is not enough: for a
 * listener on the window it is retargeted to the outermost shadow host, so a password input inside
 * a web component looks like `<x-field>`. `composedPath()[0]` is the real target inside open
 * roots. Inside a closed root the path still starts at the host, and nothing tells a host with a
 * closed root from an element without one, so an event whose target could hide a field is not
 * recorded: unknown means no.
 */
function recordableKeyEvent(event: Event, scope: object): boolean {
  if (typeof event.composedPath !== 'function') return false;
  const target = event.composedPath()[0] as (KeyTarget & object) | undefined;
  if (target === undefined || target === null) return false;
  // Dispatched on the window or the document: no field is involved.
  if (target === scope || target.nodeType === 9) return true;
  if (typeof target.tagName !== 'string') return false;
  // The local name, as attachShadow and the input element decide: a prefixed element ("x:div",
  // "x:input" in XHTML) has a tagName that hides it.
  const tag = (
    typeof target.localName === 'string' ? target.localName : target.tagName
  ).toLowerCase();
  // A field stays secret after a "show password" toggle changed its type to text.
  if (secretFields.has(target)) return false;
  if (isSecretField(target, tag)) {
    secretFields.add(target);
    return false;
  }
  // input, textarea, select, button, a…: these cannot host a shadow tree, the target is real.
  if (!tag.includes('-') && !SHADOW_HOSTS.has(tag)) return true;
  // With an open root, a target inside it would have been composedPath()[0] instead.
  if (target.shadowRoot) return true;
  // No exception for editable elements: isContentEditable is inherited (every element inside an
  // editing host, or in designMode), and an editable element can itself host a closed root, so
  // typing into it cannot be told apart from typing into a password field in that root. Keys
  // typed into an editable div, span, p or section are therefore not recorded.
  if (tag === 'body') {
    // Keys pressed while nothing has focus go to the body. A body that matches :focus is focused
    // itself or hosts the focused element in its shadow tree: unknown again.
    try {
      return typeof target.matches === 'function' && !target.matches(':focus');
    } catch {
      return false;
    }
  }
  return false;
}

/** Rolling windows of interaction events for one global scope. */
export class BehaviorRecorder {
  readonly pointer = new RowBuffer(LIMITS.pointer);
  readonly wheel = new RowBuffer(LIMITS.wheel);
  readonly keys = new RowBuffer(LIMITS.key);
  readonly touch = new RowBuffer(LIMITS.touch);
  /** [t, 1 focus | 0 blur] */
  readonly focus = new RowBuffer(LIMITS.marks);
  /** [t, 1 visible | 0 hidden] */
  readonly visibility = new RowBuffer(LIMITS.marks);
  /** [t, 0 start | 1 end] of IME compositions (the composed text is never read). */
  readonly composition = new RowBuffer(LIMITS.marks);
  /** Inter-arrival times of coalesced pointer samples (ms): the device polling rate. */
  readonly coalescedIntervals = new RowBuffer(512);
  readonly counts: Record<string, ActivityCounts> = {};
  firstInteraction: { t: number; type: string } | null = null;
  readonly startedAt: number;
  #stop: (() => void) | null = null;

  constructor(
    private readonly scope: object,
    now: number,
  ) {
    this.startedAt = now;
  }

  get running(): boolean {
    return this.#stop !== null;
  }

  start(): void {
    if (this.#stop) return;
    const document = readProp(this.scope, 'document') as Document | undefined;
    const add = readProp(this.scope, 'addEventListener');
    const remove = readProp(this.scope, 'removeEventListener');
    if (typeof add !== 'function' || typeof remove !== 'function') return;
    const options = { capture: true, passive: true };
    const listeners: Array<[EventTarget, string, (event: Event) => void]> = [];
    const on = (target: EventTarget | undefined, type: string, fn: (event: Event) => void) => {
      if (!target) return;
      target.addEventListener(type, fn, options);
      listeners.push([target, type, fn]);
    };
    const windowTarget = this.scope as EventTarget;
    for (const type of POINTER_TYPES)
      on(windowTarget, type, (e) => this.onPointer(e as PointerEvent));
    on(windowTarget, 'wheel', (e) => this.onWheel(e as WheelEvent));
    on(windowTarget, 'keydown', (e) => this.onKey(e as KeyboardEvent, 0));
    on(windowTarget, 'keyup', (e) => this.onKey(e as KeyboardEvent, 1));
    on(windowTarget, 'compositionstart', (e) => this.onComposition(e, 0));
    on(windowTarget, 'compositionend', (e) => this.onComposition(e, 1));
    for (const type of TOUCH_TYPES) on(windowTarget, type, (e) => this.onTouch(e as TouchEvent));
    on(windowTarget, 'focus', (e) => {
      if (e.target === this.scope) this.focus.push([e.timeStamp, 1]);
    });
    on(windowTarget, 'blur', (e) => {
      if (e.target === this.scope) this.focus.push([e.timeStamp, 0]);
    });
    on(document, 'visibilitychange', (e) =>
      this.visibility.push([e.timeStamp, document?.visibilityState === 'visible' ? 1 : 0]),
    );
    this.#stop = () => {
      for (const [target, type, fn] of listeners) target.removeEventListener(type, fn, options);
    };
  }

  stop(): void {
    this.#stop?.();
    this.#stop = null;
  }

  private count(event: Event): void {
    const entry = this.counts[event.type] ?? { trusted: 0, untrusted: 0 };
    this.counts[event.type] = entry;
    if (event.isTrusted) entry.trusted += 1;
    else entry.untrusted += 1;
    if (event.isTrusted && !this.firstInteraction && event.type !== 'pointermove') {
      this.firstInteraction = { t: event.timeStamp, type: event.type };
    }
  }

  private onPointer(event: PointerEvent): void {
    this.count(event);
    const kind = POINTER_KINDS.indexOf(event.pointerType as (typeof POINTER_KINDS)[number]);
    let coalesced = 0;
    if (event.type === 'pointermove' && typeof event.getCoalescedEvents === 'function') {
      const samples = event.getCoalescedEvents();
      coalesced = samples.length;
      for (let i = 1; i < samples.length; i++) {
        const gap =
          (samples[i] as PointerEvent).timeStamp - (samples[i - 1] as PointerEvent).timeStamp;
        if (gap > 0) this.coalescedIntervals.push([gap]);
      }
    }
    this.pointer.push([
      event.timeStamp,
      POINTER_TYPES.indexOf(event.type as (typeof POINTER_TYPES)[number]),
      num(event.clientX),
      num(event.clientY),
      num(event.buttons),
      num(event.movementX),
      num(event.movementY),
      kind < 0 ? 3 : kind,
      num(event.pressure),
      num(event.tiltX),
      num(event.tiltY),
      num(event.width),
      num(event.height),
      event.isTrusted ? 1 : 0,
      coalesced,
    ]);
  }

  private onWheel(event: WheelEvent): void {
    this.count(event);
    this.wheel.push([
      event.timeStamp,
      num(event.deltaX),
      num(event.deltaY),
      num(event.deltaZ),
      num(event.deltaMode),
      event.isTrusted ? 1 : 0,
    ]);
  }

  private onComposition(event: Event, type: 0 | 1): void {
    if (!recordableKeyEvent(event, this.scope)) return;
    this.composition.push([event.timeStamp, type]);
  }

  private onKey(event: KeyboardEvent, type: 0 | 1): void {
    if (!recordableKeyEvent(event, this.scope)) return;
    this.count(event);
    this.keys.push([
      event.timeStamp,
      type,
      keyClass(typeof event.code === 'string' ? event.code : ''),
      event.repeat ? 1 : 0,
      num(event.location, 0),
      event.isComposing ? 1 : 0,
      event.isTrusted ? 1 : 0,
    ]);
  }

  private onTouch(event: TouchEvent): void {
    this.count(event);
    const touch = (event.changedTouches?.[0] ?? event.touches?.[0]) as Touch | undefined;
    this.touch.push([
      event.timeStamp,
      TOUCH_TYPES.indexOf(event.type as (typeof TOUCH_TYPES)[number]),
      num(event.touches?.length, 0),
      num(touch?.clientX),
      num(touch?.clientY),
      num(touch?.radiusX),
      num(touch?.radiusY),
      num(touch?.force),
      num(touch?.rotationAngle),
      event.isTrusted ? 1 : 0,
    ]);
  }
}

const recorders = new WeakMap<object, BehaviorRecorder>();

/** The recorder of a scope, started on first use. */
export function recorderFor(scope: object, now = 0): BehaviorRecorder {
  let recorder = recorders.get(scope);
  if (!recorder) {
    recorder = new BehaviorRecorder(scope, now);
    recorders.set(scope, recorder);
  }
  recorder.start();
  return recorder;
}

/** Stops the recorder of a scope and drops what it holds; the next one starts empty. */
export function forgetRecorder(scope: object): void {
  recorders.get(scope)?.stop();
  recorders.delete(scope);
}

/** Sorted distinct values, at most `limit`. */
export function distinct(values: Iterable<number>, limit = 64): number[] {
  const set = new Set<number>();
  for (const value of values) {
    if (Number.isFinite(value)) set.add(value);
    if (set.size >= limit) break;
  }
  return [...set].sort((a, b) => a - b);
}
