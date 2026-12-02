import { toSignalError } from './errors.js';
import { readProp } from './read.js';
import type { SignalError } from './types.js';

// Helpers shared by collectors. Raw values stay exactly as observed (ADR 0002); these only make
// reads safe and keep values JSON-representable without losing information.

/** A JSON-safe number: non-finite values and negative zero become strings ("NaN", "-0"). */
export type RawNumber = number | 'NaN' | 'Infinity' | '-Infinity' | '-0';

/**
 * Encodes a number so that JSON keeps it exactly: `JSON.stringify` turns NaN and ±Infinity into
 * null and drops the sign of -0, so those travel as strings.
 */
export function rawNumber(value: number): RawNumber {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return 'Infinity';
  if (value === Number.NEGATIVE_INFINITY) return '-Infinity';
  if (Object.is(value, -0)) return '-0';
  return value;
}

/** `rawNumber` for unknown input; `null` when it is not a number. */
export function rawNumberOrNull(value: unknown): RawNumber | null {
  return typeof value === 'number' ? rawNumber(value) : null;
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
