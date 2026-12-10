import type { CollectPayload } from './payload.js';
import { encodeString, toWellFormedString } from './probe.js';

// Ingest accepts only I-JSON (RFC 7493): no string, member name included, may hold an unpaired
// surrogate. JSON.stringify would write one as an escape such as "\ud800", which ingest rejects
// with 400. Before a payload is serialised, raw values keep such strings losslessly in the tagged
// form `{ $js: 'string', v: [UTF-16 code units] }`; envelope strings (error texts, page fields),
// whose schema types are plain strings, and member names get U+FFFD instead
// (docs/specs/collect-payload.md, "Number and binary encoding").

type Json = unknown;

function hasToJson(value: object): value is { toJSON: () => unknown } {
  return typeof (value as { toJSON?: unknown }).toJSON === 'function';
}

/**
 * A raw value with every string that is not well-formed in the tagged form. Objects that are
 * already tagged (`$js`) pass unchanged; `toJSON` is honoured as JSON.stringify would.
 */
export function wireRaw(value: unknown): Json {
  if (typeof value === 'string') return encodeString(value);
  if (value === null || typeof value !== 'object') return value;
  if (hasToJson(value)) return wireRaw(value.toJSON());
  if (Array.isArray(value)) return value.map(wireRaw);
  if ('$js' in value) return value;
  const out: Record<string, Json> = {};
  for (const [key, item] of Object.entries(value)) out[toWellFormedString(key)] = wireRaw(item);
  return out;
}

/** A JSON tree with every string and member name made well-formed (lossy, U+FFFD). */
export function wellFormedTree(value: unknown): Json {
  if (typeof value === 'string') return toWellFormedString(value);
  if (value === null || typeof value !== 'object') return value;
  if (hasToJson(value)) return wellFormedTree(value.toJSON());
  if (Array.isArray(value)) return value.map(wellFormedTree);
  const out: Record<string, Json> = {};
  for (const [key, item] of Object.entries(value))
    out[toWellFormedString(key)] = wellFormedTree(item);
  return out;
}

function wireSignal(signal: object): Json {
  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(signal)) {
    if (key === 'raw') out[key] = wireRaw(value);
    else if (key === 'rawRuns' && Array.isArray(value)) out[key] = value.map(wireRaw);
    else out[toWellFormedString(key)] = wellFormedTree(value);
  }
  return out;
}

/**
 * The payload as ingest accepts it (I-JSON), member order kept: raw values (`raw`, `rawRuns`)
 * through `wireRaw`, everything else through `wellFormedTree`.
 */
export function toWire(payload: CollectPayload): Json {
  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(payload)) {
    out[key] =
      key === 'signals' && Array.isArray(value)
        ? value.map((signal: object) => wireSignal(signal))
        : wellFormedTree(value);
  }
  return out;
}
