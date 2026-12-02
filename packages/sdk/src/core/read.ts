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

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

/** Array of strings, or `null` when the value is not an array. Non-string items are dropped. */
export function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === 'string');
}

/**
 * Reads `key` from every item of an array-like host collection (PluginArray, MimeTypeArray,
 * plain arrays). Returns `null` when the collection is absent.
 */
export function listOf(collection: unknown, key: string): string[] | null {
  const length = asNumber(readProp(collection, 'length'));
  if (length === null) return null;
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    const value = asString(readProp(readProp(collection, String(i)), key));
    if (value !== null) out.push(value);
  }
  return out;
}
