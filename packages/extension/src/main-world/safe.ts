/**
 * What the observer uses instead of the built-in prototypes' methods (review finding
 * extension-docs-r3-1). The page shares those prototypes with the observer, and scripts replace
 * methods on them, or add `toJSON`, getters and setters to `Object.prototype`, for reasons of their
 * own (polyfills, anti-tamper, stealth), which must not change or drop what the observer records.
 * So collections here call the methods captured when the
 * observer started, events and batches have no prototype, lists grow by defining their entries,
 * and `toJson` reads own data only. This is not a defence against a page written to defeat this
 * observer, which no code in the page's realm can be: see the README's threat model, also for what
 * is left to the page's own methods all the same (who made a call, URLs and font names).
 */

import { bare } from './hooks.ts';
import { P } from './pristine.ts';

const mapProto = Map.prototype;
const setProto = Set.prototype;
const weakMapProto = WeakMap.prototype;
const weakSetProto = WeakSet.prototype;
const sizeOf = (proto: object) =>
  P.getOwnPropertyDescriptor(proto, 'size')?.get as (this: unknown) => number;

const M = {
  get: mapProto.get,
  set: mapProto.set,
  has: mapProto.has,
  delete: mapProto.delete,
  clear: mapProto.clear,
  forEach: mapProto.forEach,
  size: sizeOf(mapProto),
};
const weakRefDeref = WeakRef.prototype.deref;
const S = {
  add: setProto.add,
  has: setProto.has,
  size: sizeOf(setProto),
};
const WM = {
  get: weakMapProto.get,
  set: weakMapProto.set,
  has: weakMapProto.has,
  delete: weakMapProto.delete,
};
const WS = { add: weakSetProto.add, has: weakSetProto.has };

/** Defines `size` on a collection class from the captured getter. */
function defineSize(proto: object, getter: (this: unknown) => number): void {
  P.defineProperty(
    proto,
    'size',
    bare({
      get(this: unknown): number {
        return P.apply(getter, this, []) as number;
      },
      configurable: true,
    }),
  );
}

export class SafeMap<K, V> extends P.Map<K, V> {
  override get(key: K): V | undefined {
    return P.apply(M.get, this, [key]) as V | undefined;
  }
  override set(key: K, value: V): this {
    P.apply(M.set, this, [key, value]);
    return this;
  }
  override has(key: K): boolean {
    return P.apply(M.has, this, [key]) as boolean;
  }
  override delete(key: K): boolean {
    return P.apply(M.delete, this, [key]) as boolean;
  }
  override clear(): void {
    P.apply(M.clear, this, []);
  }
  /** Calls `fn` for each entry in insertion order, without the iterator protocol. */
  each(fn: (value: V, key: K) => void): void {
    P.apply(M.forEach, this, [fn]);
  }
}
defineSize(SafeMap.prototype, M.size);

export class SafeSet<T> extends P.Set<T> {
  override add(value: T): this {
    P.apply(S.add, this, [value]);
    return this;
  }
  override has(value: T): boolean {
    return P.apply(S.has, this, [value]) as boolean;
  }
}
defineSize(SafeSet.prototype, S.size);

export class SafeWeakMap<K extends object, V> extends P.WeakMap<K, V> {
  override get(key: K): V | undefined {
    return P.apply(WM.get, this, [key]) as V | undefined;
  }
  override set(key: K, value: V): this {
    P.apply(WM.set, this, [key, value]);
    return this;
  }
  override has(key: K): boolean {
    return P.apply(WM.has, this, [key]) as boolean;
  }
  override delete(key: K): boolean {
    return P.apply(WM.delete, this, [key]) as boolean;
  }
}

export class SafeWeakSet<T extends object> extends P.WeakSet<T> {
  override add(value: T): this {
    P.apply(WS.add, this, [value]);
    return this;
  }
  override has(value: T): boolean {
    return P.apply(WS.has, this, [value]) as boolean;
  }
}

/** The object a weak reference holds, if it is still alive. */
export function derefOf<T extends object>(ref: WeakRef<T>): T | undefined {
  return P.apply(weakRefDeref, ref, []) as T | undefined;
}

const entry = bare({
  value: undefined as unknown,
  writable: true,
  enumerable: true,
  configurable: true,
});

/** Adds `value` at the end of `items` without `push` or a setter the page put on a prototype. */
export function append<T>(items: T[], value: T): void {
  entry.value = value;
  P.defineProperty(items, items.length, entry);
  entry.value = undefined;
}

export function sliceOf(text: string, start: number, end?: number): string {
  return P.apply(P.stringSlice, text, end === undefined ? [start] : [start, end]) as string;
}

export function indexIn(text: string, search: string, from = 0): number {
  return P.apply(P.stringIndexOf, text, [search, from]) as number;
}

export function lowerOf(text: string): string {
  return P.apply(P.stringToLowerCase, text, []) as string;
}

export function upperOf(text: string): string {
  return P.apply(P.stringToUpperCase, text, []) as string;
}

export function execOn(pattern: RegExp, text: string): RegExpExecArray | null {
  return P.apply(P.regexpExec, pattern, [text]) as RegExpExecArray | null;
}

/** Nesting below which `toJson` writes `null`: the observer's data is a few levels deep. */
const MAX_JSON_DEPTH = 32;

/**
 * JSON of the observer's own data, as `JSON.stringify` writes it, read from own data properties
 * only: `toJSON`, getters and the methods of built-in prototypes are never consulted. Plain
 * objects (with or without a prototype), arrays, strings, numbers, booleans and null; members
 * that are undefined, functions, symbols or accessors are left out of objects and written as null
 * in arrays. A proxy of the page's can still run its code, or throw: the recorder writes each
 * event on its own.
 */
export function toJson(value: unknown): string {
  return json(value, 0) ?? 'null';
}

/** An own data property of `object`; undefined for an accessor or none. */
function ownData(object: object, key: PropertyKey): unknown {
  const descriptor = P.getOwnPropertyDescriptor(object, key);
  return descriptor && P.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function json(value: unknown, depth: number): string | undefined {
  switch (typeof value) {
    case 'string':
    case 'number':
      // No lookups for primitives: `JSON.stringify` consults `toJSON` only on objects.
      return P.stringify(value) as string;
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object': {
      if (value === null) return 'null';
      if (depth >= MAX_JSON_DEPTH) return 'null';
      if (P.isArray(value)) {
        let out = '[';
        for (let i = 0; i < value.length; i++) {
          // A hole would be read from the prototype.
          out += `${i > 0 ? ',' : ''}${json(ownData(value, i), depth + 1) ?? 'null'}`;
        }
        return `${out}]`;
      }
      const keys = P.keys(value);
      let out = '{';
      let first = true;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i] as string;
        const member = json(ownData(value, key), depth + 1);
        if (member === undefined) continue;
        out += `${first ? '' : ','}${P.stringify(key) as string}:${member}`;
        first = false;
      }
      return `${out}}`;
    }
    default:
      return undefined;
  }
}
