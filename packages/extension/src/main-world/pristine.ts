/**
 * Built-ins captured when the observer starts, before any page script runs. The page can replace
 * the globals later; the observer keeps using these originals.
 */

type ErrorWithCapture = ErrorConstructor & {
  captureStackTrace?: (target: object, constructorOpt?: unknown) => void;
};

const ErrorCtor = Error as ErrorWithCapture;

export const P = {
  apply: Reflect.apply,
  construct: Reflect.construct,
  defineProperty: Reflect.defineProperty,
  getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor,
  getPrototypeOf: Reflect.getPrototypeOf,
  setPrototypeOf: Reflect.setPrototypeOf,
  hasOwn: Object.hasOwn,
  objectToString: Object.prototype.toString,
  stringify: JSON.stringify,
  Error: ErrorCtor,
  captureStackTrace:
    typeof ErrorCtor.captureStackTrace === 'function' ? ErrorCtor.captureStackTrace : undefined,
  Proxy,
  WeakMap,
  WeakRef,
  Map,
  Set,
  symbolFor: Symbol.for,
  promiseThen: Promise.prototype.then,
  isArray: Array.isArray,
} as const;
