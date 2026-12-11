/**
 * Defensive readers for web APIs. Getters on host objects can throw or be tampered with, and a
 * missing property must stay distinguishable from an empty one, so absent values become `null`.
 */

export function readProp(target: unknown, key: string): unknown {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
    return undefined;
  }
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * `Object.hasOwn`, which Safari 15.0 to 15.3, Chrome before 93 and Firefox before 92 lack. Throws
 * where it does.
 */
export function hasOwn(target: object, key: string): boolean {
  return Object.getOwnPropertyDescriptor(target, key) !== undefined;
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

/** More items than any host collection has. */
export const MAX_LIST_LENGTH = 10_000;

/**
 * The length of an array-like host collection, or `null` when it is absent or not one a real
 * collection can have: a page can put any object in its place, and reading an endless one would
 * freeze the page (review sdk-env-css-r6-3).
 */
export function listLength(collection: unknown): number | null {
  const length = asNumber(readProp(collection, 'length'));
  return length !== null && Number.isInteger(length) && length >= 0 && length <= MAX_LIST_LENGTH
    ? length
    : null;
}

/**
 * Array of strings, or `null` when the value is not an array, or one too long to be real. Non-string
 * items are dropped.
 */
export function stringArray(value: unknown): string[] | null {
  if (!isArray(value)) return null;
  const length = listLength(value);
  if (length === null) return null;
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    const item = readProp(value, String(i));
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

/** `Array.isArray`, which throws for a revoked Proxy. */
function isArray(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Reads `key` from every item of an array-like host collection (PluginArray, MimeTypeArray,
 * plain arrays). Returns `null` when the collection is absent or has no length it can have.
 */
export function listOf(collection: unknown, key: string): string[] | null {
  const length = listLength(collection);
  if (length === null) return null;
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    const value = asString(readProp(readProp(collection, String(i)), key));
    if (value !== null) out.push(value);
  }
  return out;
}
