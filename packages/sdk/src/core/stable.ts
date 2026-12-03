import { encodeString, isWellFormedString } from './probe.js';

// Canonical JSON (RFC 8785; docs/specs/evidence-bundle.md): member names sorted by UTF-16 code
// units and written one by one, numbers in ECMAScript's shortest round-trip form, strings that
// are I-JSON. Rebuilding a sorted object and calling JSON.stringify is not enough: ECMAScript
// lists array-index member names ("9", "10", "3379") first and in numeric order, whatever the
// insertion order.

function hasToJson(value: object): value is { toJSON: () => unknown } {
  return typeof (value as { toJSON?: unknown }).toJSON === 'function';
}

function quote(text: string): string {
  if (!isWellFormedString(text)) {
    throw new TypeError('canonical JSON: a string holds an unpaired surrogate (not I-JSON)');
  }
  return JSON.stringify(text);
}

/** `undefined`, functions and symbols: left out of objects and written as null in arrays. */
function omitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function write(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonical JSON: ${String(value)} is not a JSON number`);
      }
      return JSON.stringify(value);
    case 'string':
      return quote(value);
    case 'bigint':
      throw new TypeError('canonical JSON: BigInt values are not JSON');
    case 'object':
      break;
    default:
      throw new TypeError(`canonical JSON: a ${typeof value} is not a JSON value`);
  }
  const object = value as object;
  if (hasToJson(object)) return write(object.toJSON());
  if (Array.isArray(object)) {
    return `[${object.map((item) => (omitted(item) ? 'null' : write(item))).join(',')}]`;
  }
  const record = object as Record<string, unknown>;
  const members: string[] = [];
  // The default sort compares UTF-16 code units, as RFC 8785 requires.
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (omitted(item)) continue;
    members.push(`${quote(key)}:${write(item)}`);
  }
  return `{${members.join(',')}}`;
}

/**
 * Canonical JSON (RFC 8785) of a JSON value, as `envDigest` and evidence bundles hash it. Throws
 * a TypeError for what canonical JSON cannot hold: a string or member name with an unpaired
 * surrogate, a non-finite number, a BigInt. `toJSON` is honoured, and `undefined` members are left
 * out, as JSON.stringify does.
 */
export function stableStringify(value: unknown): string {
  return write(value);
}

function comparable(value: unknown): unknown {
  // undefined (a raw value of its own), functions and symbols are not JSON either.
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return `#${typeof value}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return `#${String(value)}`;
  if (typeof value === 'bigint') return `#${value}n`;
  if (typeof value === 'string') return encodeString(value);
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    return Array.from(value as unknown as ArrayLike<number>, comparable);
  }
  if (hasToJson(value)) return comparable(value.toJSON());
  if (Array.isArray(value)) return value.map(comparable);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[isWellFormedString(key) ? key : JSON.stringify(key)] = comparable(item);
  }
  return out;
}

/**
 * A key for comparing the raw values of repeated runs: the canonical JSON of the value after what
 * JSON cannot carry is made comparable (non-finite numbers and BigInt as `#…` strings, strings
 * with an unpaired surrogate in the lossless `$js` form, typed arrays as arrays). Never throws on
 * such values.
 */
export function runKey(value: unknown): string {
  return write(comparable(value));
}
