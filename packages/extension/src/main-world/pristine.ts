/**
 * Built-ins captured when the observer starts, before any page script runs. Scripts replace the
 * globals, and the methods on built-in prototypes, later, for reasons of their own; the observer
 * keeps using these originals, called with `P.apply` (see safe.ts). It does not withstand a page
 * written against it (see the README's threat model).
 */

type ErrorWithCapture = ErrorConstructor & {
  captureStackTrace?: (target: object, constructorOpt?: unknown) => void;
};

const ErrorCtor = Error as ErrorWithCapture;

/** An accessor's original getter, or undefined where the prototype does not have it. */
function getter(proto: object | undefined, name: string): (() => unknown) | undefined {
  const get = proto ? Reflect.getOwnPropertyDescriptor(proto, name)?.get : undefined;
  return typeof get === 'function' ? (get as () => unknown) : undefined;
}

const UrlCtor = typeof URL === 'function' ? URL : undefined;

export const P = {
  apply: Reflect.apply,
  construct: Reflect.construct,
  defineProperty: Reflect.defineProperty,
  getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor,
  getPrototypeOf: Reflect.getPrototypeOf,
  setPrototypeOf: Reflect.setPrototypeOf,
  hasOwn: Object.hasOwn,
  stringify: JSON.stringify,
  Error: ErrorCtor,
  captureStackTrace:
    typeof ErrorCtor.captureStackTrace === 'function' ? ErrorCtor.captureStackTrace : undefined,
  Proxy,
  URL: UrlCtor,
  urlHref: getter(UrlCtor?.prototype, 'href'),
  urlProtocol: getter(UrlCtor?.prototype, 'protocol'),
  WeakMap,
  WeakRef,
  Map,
  Set,
  symbolFor: Symbol.for,
  promiseThen: Promise.prototype.then,
  isArray: Array.isArray,
  keys: Object.keys,
  WeakSet,
  round: Math.round,
  floor: Math.floor,
  abs: Math.abs,
  max: Math.max,
  min: Math.min,
  random: Math.random,
  isFinite: Number.isFinite,
  stringSlice: String.prototype.slice,
  stringIndexOf: String.prototype.indexOf,
  stringToLowerCase: String.prototype.toLowerCase,
  stringToUpperCase: String.prototype.toUpperCase,
  regexpExec: RegExp.prototype.exec,
  numberToString: Number.prototype.toString,
} as const;
