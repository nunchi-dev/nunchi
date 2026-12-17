import { toSignalError } from './errors.js';
import { readProp } from './read.js';
import type { SignalError } from './types.js';

// Helpers shared by collectors. Raw values stay exactly as observed (ADR 0002); these only make
// reads safe and keep values JSON-representable without losing information.

/**
 * A raw value in the lossless "jsvalue" JSON form (W9 contract §1.2). Plain JSON values stay as
 * they are; what JSON would lose or change is a tagged object with the member `$js`:
 *
 * - NaN, ±Infinity and -0: `{ $js: 'number', v: 'NaN' | 'Infinity' | '-Infinity' | '-0' }`
 * - undefined: `{ $js: 'undefined' }`
 * - typed arrays: `{ $js: '<TypedArrayName>', v: [numbers] }`, special elements as the strings
 *   above (for example the Float32Array that `getParameter(ALIASED_LINE_WIDTH_RANGE)` returns)
 * - host objects, and objects `encodeJs` does not write out: `{ $js: 'object', v: '<constructor
 *   name, or the type>' }`
 * - strings that are not well-formed UTF-16 (an unpaired surrogate, which I-JSON forbids):
 *   `{ $js: 'string', v: [UTF-16 code units] }`
 *
 * No raw object uses `$js` as a member name otherwise. Decoder: `nunchi_analysis` `decode_js`.
 */
export type JsValue =
  | null
  | boolean
  | number
  | string
  | readonly JsValue[]
  | { readonly [key: string]: JsValue };

type SpecialNumber = 'NaN' | 'Infinity' | '-Infinity' | '-0';

/** An unpaired surrogate: a surrogate code point when the string is read as code points. */
const LONE_SURROGATE = /\p{Cs}/u;
const LONE_SURROGATES = /\p{Cs}/gu;
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

/** Whether a string holds an unpaired surrogate (the fallback of `isWellFormed`). */
export function hasLoneSurrogate(value: string): boolean {
  return LONE_SURROGATE.test(value);
}

type StringMethods = {
  readonly isWellFormed?: (this: string) => boolean;
  readonly toWellFormed?: (this: string) => string;
};

/** `String.prototype.isWellFormed`, or a pattern test in engines without it. */
export function isWellFormedString(value: string): boolean {
  const native = (String.prototype as StringMethods).isWellFormed;
  return typeof native === 'function' ? native.call(value) : !hasLoneSurrogate(value);
}

/**
 * `String.prototype.toWellFormed`: unpaired surrogates become U+FFFD. Lossy, so only for envelope
 * strings and member names; raw strings use the lossless `{ $js: 'string' }` form instead.
 */
export function toWellFormedString(value: string): string {
  if (isWellFormedString(value)) return value;
  const native = (String.prototype as StringMethods).toWellFormed;
  return typeof native === 'function'
    ? native.call(value)
    : value.replace(LONE_SURROGATES, REPLACEMENT_CHARACTER);
}

/** A string as JSON can carry it: as is when well-formed, otherwise its UTF-16 code units. */
export function encodeString(value: string): JsValue {
  if (isWellFormedString(value)) return value;
  const units = new Array<number>(value.length);
  for (let i = 0; i < value.length; i++) units[i] = value.charCodeAt(i);
  return { $js: 'string', v: units };
}

function specialNumber(value: number): SpecialNumber | null {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return 'Infinity';
  if (value === Number.NEGATIVE_INFINITY) return '-Infinity';
  if (Object.is(value, -0)) return '-0';
  return null;
}

function constructorName(value: object): string | undefined {
  try {
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

/** How deep `encodeJs` follows nested arrays and objects; ingest allows 56 levels in a payload. */
const MAX_ENCODED_DEPTH = 32;
/** How many array elements and object members `encodeJs` writes for one value. */
const MAX_ENCODED_MEMBERS = 10_000;

/** What `encodeJs` is in the middle of: the containers around a value, and the room left. */
interface Encoding {
  readonly around: object[];
  room: number;
}

/** A value that is not written out: its constructor's name, or its type. */
function opaque(value: unknown): JsValue {
  const name = typeof value === 'object' && value !== null ? constructorName(value) : undefined;
  return { $js: 'object', v: toWellFormedString(name || typeof value) };
}

/**
 * Encodes a JavaScript value losslessly for JSON (mirrors W9's reference collector `js()`). It
 * never throws and always ends: pages can put anything behind a property (review
 * sdk-env-css-r5-4). An object inside itself, one that throws when it is read (a Proxy), one
 * nested or grown past any real value, and one that uses the member `$js` itself becomes
 * `{ $js: 'object' }`, like a host object, and the values around it stay.
 */
export function encodeJs(value: unknown): JsValue {
  return encodeWithin(value, { around: [], room: MAX_ENCODED_MEMBERS });
}

function encodeWithin(value: unknown, encoding: Encoding): JsValue {
  if (value === undefined) return { $js: 'undefined' };
  if (typeof value === 'number') {
    const special = specialNumber(value);
    return special === null ? value : { $js: 'number', v: special };
  }
  if (typeof value === 'string') return encodeString(value);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return opaque(value);
  const { around } = encoding;
  if (around.length >= MAX_ENCODED_DEPTH || around.includes(value)) return opaque(value);
  around.push(value);
  try {
    return encodeObject(value, encoding);
  } catch {
    return opaque(value);
  } finally {
    around.pop();
  }
}

function encodeObject(value: object, encoding: Encoding): JsValue {
  const fits = (members: number): boolean => {
    if (!(members <= encoding.room)) return false;
    encoding.room -= members;
    return true;
  };
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const list = value as unknown as ArrayLike<unknown>;
    if (!fits(list.length)) return opaque(value);
    const element = (x: unknown): JsValue => {
      const tagged = encodeWithin(x, encoding);
      return tagged !== null && typeof tagged === 'object' && 'v' in tagged
        ? (tagged as { v: JsValue }).v
        : tagged;
    };
    const name = constructorName(value) ?? 'TypedArray';
    return { $js: name, v: Array.from(list, element) };
  }
  if (Array.isArray(value)) {
    if (!fits(value.length)) return opaque(value);
    return value.map((item) => encodeWithin(item, encoding));
  }
  const name = constructorName(value);
  if (name !== undefined && name !== '' && name !== 'Object') return opaque(value);
  const keys = Object.keys(value);
  if (!fits(keys.length) || keys.includes('$js')) return opaque(value);
  const out: Record<string, JsValue> = {};
  for (const key of keys) {
    out[toWellFormedString(key)] = encodeWithin(readProp(value, key), encoding);
  }
  return out;
}

/** A number as a JsValue (tagged when JSON cannot hold it), or `null` when it is not a number. */
export function jsNumber(value: unknown): JsValue {
  return typeof value === 'number' ? encodeJs(value) : null;
}

/** Absent (`undefined`) becomes `null`, as the collect payload requires; anything else is kept. */
export function opt<T>(value: T | undefined): T | null {
  return value === undefined ? null : value;
}

/** A finite number or `null`. */
export function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

export type Attempt<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SignalError };

/** Runs `fn`, capturing a thrown error as data: error texts are signals too (plan §4). */
export function attempt<T>(fn: () => T): Attempt<T> {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error: toSignalError(error) };
  }
}

/** Awaits `promise` for at most `ms`; a timeout becomes an error named TimeoutError. */
export async function settle<T>(
  promise: Promise<T> | T,
  ms: number,
  label = 'operation',
): Promise<Attempt<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(Object.assign(new Error(`${label} exceeded ${ms} ms`), { name: 'TimeoutError' })),
        ms,
      );
    });
    return { ok: true, value: await Promise.race([Promise.resolve(promise), timeout]) };
  } catch (error) {
    return { ok: false, error: toSignalError(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Room a collector leaves itself before the runner's time limit ends at `CollectContext.deadline`:
 * after its last wait it still builds and returns its record, and the runner settles it.
 */
export const DEADLINE_MARGIN_MS = 100;

/**
 * How long a collector may still wait for something, in milliseconds: at most `capMs`, and never
 * past `deadline` less `DEADLINE_MARGIN_MS`, so that what it has already read is returned rather
 * than lost to the runner's time limit (#59). Zero when no time is left. `capMs` also keeps the
 * result finite when the deadline is not (`setTimeout` fires at once for an infinite delay), and
 * it is the whole wait when the time left cannot be read: a page that took the clocks away makes
 * `now()` NaN (see core/time-limit.ts), and a NaN delay would end every wait at once.
 */
export function waitBudget(deadline: number, now: () => number, capMs: number): number {
  const left = deadline - DEADLINE_MARGIN_MS - now();
  if (Number.isNaN(left)) return capMs;
  return Math.max(0, Math.min(capMs, left));
}

/** The value of a settled attempt, or `null`. */
export function valueOr<T>(result: Attempt<T>): T | null {
  return result.ok ? result.value : null;
}

/** The error of a settled attempt, or `null`. */
export function errorOf<T>(result: Attempt<T>): SignalError | null {
  return result.ok ? null : result.error;
}

/** Calls `target[name](...args)` with `target` as `this`; throws when it is not a function. */
export function invoke(target: unknown, name: string, ...args: unknown[]): unknown {
  const fn = readProp(target, name);
  if (typeof fn !== 'function') {
    throw Object.assign(new TypeError(`${name} is not a function`), { name: 'TypeError' });
  }
  return (fn as (...a: unknown[]) => unknown).apply(target, args);
}

/** Whether `target[name]` is a function, without calling it. */
export function hasMethod(target: unknown, name: string): boolean {
  return typeof readProp(target, name) === 'function';
}

/** Own property names of an object (engine order), or `null` when it is not an object. */
export function ownNames(target: unknown): string[] | null {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return null;
  try {
    return Object.getOwnPropertyNames(target);
  } catch {
    return null;
  }
}

/** The document of a window-like scope, or `null` in workers. */
export function documentOf(scope: object): Document | null {
  const document = readProp(scope, 'document');
  return document && typeof document === 'object' ? (document as Document) : null;
}

/** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Resolves on the next animation frame (or after 50 ms where rAF does not run). */
export function nextFrame(scope: object): Promise<number> {
  const raf = readProp(scope, 'requestAnimationFrame');
  return new Promise((resolve) => {
    let done = false;
    const finish = (time: number) => {
      if (done) return;
      done = true;
      resolve(time);
    };
    if (typeof raf === 'function') (raf as (cb: (t: number) => void) => number).call(scope, finish);
    setTimeout(() => finish(Number.NaN), 50);
  });
}

/** Removes an element, ignoring errors (it may already be detached). */
export function removeQuietly(node: { remove?: () => void } | null | undefined): void {
  try {
    node?.remove?.();
  } catch {
    // Already removed.
  }
}

/**
 * A hidden container appended to the document for layout probes, isolated from page styles as
 * far as inline styles allow. The caller removes it.
 */
export function probeContainer(document: Document): HTMLElement {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText =
    'position:absolute!important;left:-10000px!important;top:0!important;visibility:hidden!important;' +
    'pointer-events:none!important;contain:layout style!important;';
  (document.body ?? document.documentElement).appendChild(host);
  return host;
}
