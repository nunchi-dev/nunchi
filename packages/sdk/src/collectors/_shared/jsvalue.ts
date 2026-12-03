/**
 * Lossless JSON encoding of JavaScript values in raw records (the tagged "jsvalue" form agreed for
 * W9's adapters, docs/proposals/W9-contract.md §1.2). Plain JSON values stay as they are; anything
 * JSON would lose or change is tagged with `$js`:
 *
 * - NaN, ±Infinity and -0: `{ $js: 'number', v: 'NaN' | 'Infinity' | '-Infinity' | '-0' }`
 * - undefined: `{ $js: 'undefined' }`
 * - typed arrays: `{ $js: '<TypedArrayName>', v: [numbers] }`, special values as strings
 * - host objects: `{ $js: 'object', v: '<constructor name>' }`
 *
 * Track W1 moves this encoder into `core/probe.ts`; collectors switch to it once that lands.
 */
export type JsValue =
  | null
  | boolean
  | number
  | string
  | readonly JsValue[]
  | { readonly [key: string]: JsValue };

function special(value: number): 'NaN' | 'Infinity' | '-Infinity' | '-0' | null {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return 'Infinity';
  if (value === Number.NEGATIVE_INFINITY) return '-Infinity';
  if (Object.is(value, -0)) return '-0';
  return null;
}

/** Mirrors `js()` of W9's reference collector (analysis/tests/adapters/golden/collect.js). */
export function encodeJs(value: unknown): JsValue {
  if (value === undefined) return { $js: 'undefined' };
  if (typeof value === 'number') {
    const tag = special(value);
    return tag === null ? value : { $js: 'number', v: tag };
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const item = (x: unknown): JsValue => {
      const tagged = encodeJs(x);
      return tagged !== null && typeof tagged === 'object' && 'v' in tagged
        ? (tagged as { v: JsValue }).v
        : tagged;
    };
    return {
      $js: value.constructor.name,
      v: Array.from(value as unknown as ArrayLike<unknown>, item),
    };
  }
  if (Array.isArray(value)) return value.map(encodeJs);
  if (typeof value === 'object') {
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === 'string' && name !== '' && name !== 'Object') {
      return { $js: 'object', v: name };
    }
    const out: Record<string, JsValue> = {};
    for (const key of Object.keys(value)) {
      out[key] = encodeJs((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return { $js: 'object', v: typeof value };
}

/** A number as a JsValue (tagged when JSON cannot hold it), or `null` for anything else. */
export function jsNumber(value: unknown): JsValue {
  return typeof value === 'number' ? encodeJs(value) : null;
}
