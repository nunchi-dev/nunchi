/**
 * Transparent wrappers around page-visible APIs. A wrapper always calls the original with the same
 * `this`, arguments and `new.target`, returns its result or rethrows its exact error, and runs the
 * observer callback afterwards inside `safe`, so observation can never change what the page sees.
 * Wrappers are Proxies, which keep `name`, `length` and the prototype chain of the original.
 */

import { P } from './pristine.ts';

export type Win = Window & typeof globalThis;

type AnyFunction = (...args: unknown[]) => unknown;
export type AfterCall = (self: unknown, args: unknown[], result: unknown, threw: boolean) => void;

let anchor: AnyFunction | undefined;

/** The trap currently running; stack capture starts below it so only page frames remain. */
export function stackAnchor(): AnyFunction | undefined {
  return anchor;
}

export function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // Observation must never disturb the page.
  }
}

function runAfter(trap: AnyFunction, fn: () => void): void {
  const previous = anchor;
  anchor = trap;
  try {
    fn();
  } catch {
    // Ignored, see safe().
  } finally {
    anchor = previous;
  }
}

/** Handler and descriptor objects without a prototype, immune to `Object.prototype` pollution. */
export function bare<T extends object>(value: T): T {
  P.setPrototypeOf(value, null);
  return value;
}

function wrapFunction(original: AnyFunction, after: AfterCall): AnyFunction {
  const handler = bare({
    apply(target: AnyFunction, self: unknown, args: unknown[]): unknown {
      let result: unknown;
      try {
        result = P.apply(target, self, args);
      } catch (error) {
        runAfter(handler.apply as AnyFunction, () => after(self, args, undefined, true));
        throw error;
      }
      runAfter(handler.apply as AnyFunction, () => after(self, args, result, false));
      return result;
    },
  });
  return new P.Proxy(original, handler);
}

export function hookMethod(target: object | undefined, name: string, after: AfterCall): boolean {
  if (!target) return false;
  const descriptor = P.getOwnPropertyDescriptor(target, name);
  if (!descriptor || typeof descriptor.value !== 'function') return false;
  return P.defineProperty(
    target,
    name,
    bare({ ...descriptor, value: wrapFunction(descriptor.value as AnyFunction, after) }),
  );
}

export interface AccessorHooks {
  get?: (self: unknown, value: unknown) => void;
  set?: (self: unknown, value: unknown) => void;
}

export function hookAccessor(
  target: object | undefined,
  name: string,
  hooks: AccessorHooks,
): boolean {
  if (!target) return false;
  const descriptor = P.getOwnPropertyDescriptor(target, name);
  if (!descriptor || (!descriptor.get && !descriptor.set)) return false;
  const next = bare({ ...descriptor });
  const onGet = hooks.get;
  const onSet = hooks.set;
  if (onGet && descriptor.get) {
    next.get = wrapFunction(descriptor.get as AnyFunction, (self, _args, result, threw) => {
      if (!threw) onGet(self, result);
    }) as () => unknown;
  }
  if (onSet && descriptor.set) {
    next.set = wrapFunction(descriptor.set as AnyFunction, (self, args, _result, threw) => {
      if (!threw) onSet(self, args[0]);
    }) as (value: unknown) => void;
  }
  return P.defineProperty(target, name, next);
}

/**
 * Wraps a constructor on `owner` (usually the window). `prototype.constructor` is pointed at the
 * wrapper so that `instance.constructor === GlobalName` still holds.
 */
export function hookConstructor(
  owner: object,
  name: string,
  after: (instance: object, args: unknown[]) => void,
): boolean {
  const descriptor = P.getOwnPropertyDescriptor(owner, name);
  const original = descriptor?.value as (AnyFunction & { prototype?: object }) | undefined;
  if (!descriptor || typeof original !== 'function') return false;
  const handler = bare({
    construct(target: AnyFunction, args: unknown[], newTarget: AnyFunction): object {
      const instance = P.construct(
        target as unknown as new (
          ...a: unknown[]
        ) => object,
        args,
        newTarget === wrapper ? target : newTarget,
      );
      runAfter(handler.construct as unknown as AnyFunction, () => after(instance, args));
      return instance;
    },
  });
  const wrapper = new P.Proxy(original, handler);
  const prototype = original.prototype;
  if (prototype) {
    const ctor = P.getOwnPropertyDescriptor(prototype, 'constructor');
    if (ctor && ctor.value === original) {
      P.defineProperty(prototype, 'constructor', bare({ ...ctor, value: wrapper }));
    }
  }
  return P.defineProperty(owner, name, bare({ ...descriptor, value: wrapper }));
}

// ── Reading page objects without running page code ──────────────────────────────────────────────

export function protoOf(win: Win, name: string): object | undefined {
  const ctor = (win as unknown as Record<string, unknown>)[name];
  if (typeof ctor !== 'function') return undefined;
  const prototype = (ctor as { prototype?: unknown }).prototype;
  return typeof prototype === 'object' && prototype !== null ? prototype : undefined;
}

/** The original getter for `name` on `proto` or its ancestors, as a function that never throws. */
export function getterOf(proto: object | undefined, name: string): (self: unknown) => unknown {
  for (let owner = proto; owner; owner = P.getPrototypeOf(owner) ?? undefined) {
    const descriptor = P.getOwnPropertyDescriptor(owner, name);
    if (!descriptor) continue;
    const get = descriptor.get;
    if (!get) return () => undefined;
    return (self) => {
      try {
        return P.apply(get, self, []);
      } catch {
        return undefined;
      }
    };
  }
  return () => undefined;
}

/** The original method `name` of `proto`, callable on a given receiver; never throws. */
export function methodOf(
  proto: object | undefined,
  name: string,
): (self: unknown, ...args: unknown[]) => unknown {
  const descriptor = proto ? P.getOwnPropertyDescriptor(proto, name) : undefined;
  const fn = descriptor?.value;
  if (typeof fn !== 'function') return () => undefined;
  return (self, ...args) => {
    try {
      return P.apply(fn as AnyFunction, self, args);
    } catch {
      return undefined;
    }
  };
}

export function isInstance(value: unknown, proto: object | undefined): boolean {
  if (!proto || typeof value !== 'object' || value === null) return false;
  let current = P.getPrototypeOf(value);
  for (let depth = 0; current && depth < 32; depth++) {
    if (current === proto) return true;
    current = P.getPrototypeOf(current);
  }
  return false;
}

/** Interface name from the built-in `Symbol.toStringTag`, for example `OscillatorNode`. */
export function tagOf(value: unknown): string {
  const tag = P.apply(P.objectToString, value, []) as string;
  return P.apply(P.stringSlice, tag, [8, -1]) as string;
}
