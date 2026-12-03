/**
 * Validation of observer batches received from a page. The page can forge or flood the channel,
 * so everything is checked, size-capped and copied into fresh objects before use.
 */

import {
  type DocRef,
  EVENT_KINDS,
  type EventKind,
  OBSERVER_PROTOCOL_VERSION,
  type ObserverBatch,
  type ObserverEvent,
  type ScriptRef,
} from './events.ts';
import { num, record, str } from './util.ts';

export const BATCH_LIMITS = {
  maxBatchChars: 1_000_000,
  maxEventsPerBatch: 500,
  maxEventDataChars: 16_000,
  maxApiLength: 160,
  maxUrlLength: 4096,
  maxStackFrames: 8,
  maxStackFrameLength: 512,
} as const;

/**
 * A document id as the observer makes it: 8 random bytes in lower-case hex. Consumers use ids as
 * keys, so a page that forges a batch cannot pick one that names something else (`constructor`,
 * `__proto__`) or one that a consumer reserves for itself.
 */
export const DOC_ID = /^[0-9a-f]{16}$/;

const KINDS = new Set<string>(EVENT_KINDS);

export function parseBatch(json: unknown): ObserverBatch | undefined {
  if (typeof json !== 'string' || json.length > BATCH_LIMITS.maxBatchChars) return undefined;
  try {
    return validateBatch(JSON.parse(json));
  } catch {
    return undefined;
  }
}

export function validateBatch(input: unknown): ObserverBatch | undefined {
  const batch = record(input);
  if (!batch || batch.v !== OBSERVER_PROTOCOL_VERSION) return undefined;
  const doc = validateDoc(batch.doc);
  if (!doc || !Array.isArray(batch.events)) return undefined;
  const events: ObserverEvent[] = [];
  for (const raw of batch.events.slice(0, BATCH_LIMITS.maxEventsPerBatch)) {
    const event = validateEvent(raw);
    if (event) events.push(event);
  }
  const result: ObserverBatch = { v: OBSERVER_PROTOCOL_VERSION, doc, events };
  const suppressed = validateCounts(batch.suppressed);
  if (suppressed) result.suppressed = suppressed;
  // Events cut here (over the per-batch limit, or malformed) are counted, never silently lost.
  const dropped = (count(batch.dropped) ?? 0) + (batch.events.length - events.length);
  if (dropped > 0) result.dropped = dropped;
  return result;
}

function count(input: unknown): number | undefined {
  const n = num(input);
  return n !== undefined && n >= 0 ? Math.min(Math.floor(n), 1_000_000) : undefined;
}

function validateDoc(input: unknown): DocRef | undefined {
  const doc = record(input);
  const id = str(doc?.id);
  const url = str(doc?.url);
  if (!doc || id === undefined || !DOC_ID.test(id) || url === undefined) return undefined;
  if (typeof doc.top !== 'boolean') return undefined;
  return { id, url: url.slice(0, BATCH_LIMITS.maxUrlLength), top: doc.top };
}

function validateEvent(input: unknown): ObserverEvent | undefined {
  const event = record(input);
  if (!event) return undefined;
  const seq = num(event.seq);
  const t = num(event.t);
  const kind = str(event.kind);
  const api = str(event.api);
  const data = record(event.data);
  if (seq === undefined || t === undefined || !kind || !KINDS.has(kind) || api === undefined) {
    return undefined;
  }
  if (!data || api.length > BATCH_LIMITS.maxApiLength) return undefined;
  if (JSON.stringify(data).length > BATCH_LIMITS.maxEventDataChars) return undefined;
  const result: ObserverEvent = { seq, t, kind: kind as EventKind, api, data };
  const script = validateScript(event.script);
  if (script) result.script = script;
  if (Array.isArray(event.stack)) {
    result.stack = event.stack
      .filter((f): f is string => typeof f === 'string')
      .slice(0, BATCH_LIMITS.maxStackFrames)
      .map((f) => f.slice(0, BATCH_LIMITS.maxStackFrameLength));
  }
  return result;
}

function validateScript(input: unknown): ScriptRef | undefined {
  const script = record(input);
  const url = str(script?.url);
  if (!script || !url || url.length > BATCH_LIMITS.maxUrlLength) return undefined;
  const ref: ScriptRef = { url };
  const line = num(script.line);
  const col = num(script.col);
  if (line !== undefined) ref.line = line;
  if (col !== undefined) ref.col = col;
  return ref;
}

function validateCounts(input: unknown): Record<string, number> | undefined {
  const counts = record(input);
  if (!counts) return undefined;
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(counts).slice(0, 200)) {
    const n = num(value);
    if (n !== undefined && key.length <= BATCH_LIMITS.maxApiLength + 32) result[key] = n;
  }
  return result;
}
