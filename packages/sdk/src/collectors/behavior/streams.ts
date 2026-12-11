import type { CollectContext, Collector, SignalId } from '../../core/types.js';
import {
  distinct,
  forgetRecorder,
  KEY_CLASSES,
  KEY_COLUMNS,
  LIMITS,
  POINTER_COLUMNS,
  POINTER_KINDS,
  POINTER_TYPES,
  type RowBuffer,
  recorderFor,
  TOUCH_COLUMNS,
  TOUCH_TYPES,
  WHEEL_COLUMNS,
} from './recorder.js';

// Behavioural streams (catalog K1–K4). Each collector returns a summary plus the event rows as a
// blob (`application/vnd.nunchi.events-f64le`: little-endian float64, row-major, columns listed
// in raw.columns). Rows are a rolling window bounded by params.limit.

export const EVENTS_MEDIA_TYPE = 'application/vnd.nunchi.events-f64le';

export interface StreamRaw {
  readonly columns: readonly string[];
  readonly rows: number;
  /** Rows dropped from the front of the rolling window. */
  readonly dropped: number;
  /** Blob ref of the rows, `null` when there are none. */
  readonly events: string | null;
}

async function stream(ctx: CollectContext, buffer: RowBuffer, columns: readonly string[]) {
  const events =
    buffer.length > 0
      ? await ctx.attachBlob({ mediaType: EVENTS_MEDIA_TYPE, data: buffer.pack(columns.length) })
      : null;
  return { columns, rows: buffer.length, dropped: buffer.dropped, events };
}

function behaviorCollector<T>(
  id: SignalId,
  params: Record<string, unknown>,
  collect: (ctx: CollectContext) => Promise<T>,
): Collector<T> {
  return {
    id,
    version: 1,
    tier: 'T2',
    stability: 'V',
    cost: 'cheap',
    contexts: ['window'],
    timeoutMs: 2000,
    params,
    supports: (env) =>
      typeof (env.global as { addEventListener?: unknown }).addEventListener === 'function',
    observe: (env) => {
      recorderFor(env.global, env.now());
    },
    unobserve: (env) => forgetRecorder(env.global),
    collect,
  };
}

const count = (rows: readonly number[][], column: number, value: number) =>
  rows.filter((row) => row[column] === value).length;

/** K1: pointer dynamics. */
export interface PointerDynamicsRaw extends StreamRaw {
  readonly byType: Record<string, number>;
  readonly byPointerKind: Record<string, number>;
  readonly untrusted: number;
}

export const pointerDynamicsCollector = behaviorCollector<PointerDynamicsRaw>(
  'behavior.pointer-dynamics',
  {
    columns: POINTER_COLUMNS,
    types: POINTER_TYPES,
    pointerKinds: [...POINTER_KINDS, 'other'],
    limit: LIMITS.pointer,
  },
  async (ctx) => {
    const buffer = recorderFor(ctx.env.global, ctx.env.now()).pointer;
    const rows = buffer.rows();
    const byType = Object.fromEntries(POINTER_TYPES.map((type, i) => [type, count(rows, 1, i)]));
    const byPointerKind = Object.fromEntries(
      [...POINTER_KINDS, 'other'].map((kind, i) => [kind, count(rows, 7, i)]),
    );
    return {
      ...(await stream(ctx, buffer, POINTER_COLUMNS)),
      byType,
      byPointerKind,
      untrusted: count(rows, 13, 0),
    };
  },
);

/** K2: scroll and wheel behaviour (wheel deltas reveal mouse wheel versus touchpad). */
export interface ScrollRaw extends StreamRaw {
  readonly deltaModes: Record<string, number>;
  /** Distinct non-zero |deltaY| values, sorted (at most 64). */
  readonly distinctDeltaY: number[];
  readonly untrusted: number;
}

export const scrollCollector = behaviorCollector<ScrollRaw>(
  'behavior.scroll',
  { columns: WHEEL_COLUMNS, limit: LIMITS.wheel },
  async (ctx) => {
    const buffer = recorderFor(ctx.env.global, ctx.env.now()).wheel;
    const rows = buffer.rows();
    return {
      ...(await stream(ctx, buffer, WHEEL_COLUMNS)),
      deltaModes: { pixel: count(rows, 4, 0), line: count(rows, 4, 1), page: count(rows, 4, 2) },
      distinctDeltaY: distinct(rows.map((row) => Math.abs(row[2] ?? 0)).filter((v) => v > 0)),
      untrusted: count(rows, 5, 0),
    };
  },
);

/** K3: keystroke timing. Key values and codes are never stored, only a coarse class. */
export interface KeystrokeTimingRaw extends StreamRaw {
  readonly keydowns: number;
  readonly repeats: number;
  readonly composingKeydowns: number;
  readonly compositions: number;
  readonly untrusted: number;
}

export const keystrokeTimingCollector = behaviorCollector<KeystrokeTimingRaw>(
  'behavior.keystroke-timing',
  { columns: KEY_COLUMNS, keyClasses: KEY_CLASSES, limit: LIMITS.key },
  async (ctx) => {
    const recorder = recorderFor(ctx.env.global, ctx.env.now());
    const rows = recorder.keys.rows();
    const downs = rows.filter((row) => row[1] === 0);
    return {
      ...(await stream(ctx, recorder.keys, KEY_COLUMNS)),
      keydowns: downs.length,
      repeats: count(downs, 3, 1),
      composingKeydowns: count(downs, 5, 1),
      compositions: count(recorder.composition.rows(), 1, 0),
      untrusted: count(rows, 6, 0),
    };
  },
);

/** K4: touch gestures. */
export interface TouchRaw extends StreamRaw {
  readonly byType: Record<string, number>;
  readonly maxTouches: number;
}

export const touchCollector = behaviorCollector<TouchRaw>(
  'behavior.touch',
  { columns: TOUCH_COLUMNS, types: TOUCH_TYPES, limit: LIMITS.touch },
  async (ctx) => {
    const buffer = recorderFor(ctx.env.global, ctx.env.now()).touch;
    const rows = buffer.rows();
    return {
      ...(await stream(ctx, buffer, TOUCH_COLUMNS)),
      byType: Object.fromEntries(TOUCH_TYPES.map((type, i) => [type, count(rows, 1, i)])),
      maxTouches: rows.reduce((max, row) => Math.max(max, row[2] ?? 0), 0),
    };
  },
);

/** K5: page activity. */
export interface PageActivityRaw {
  /** `event.timeStamp` of the first trusted interaction (ms since the time origin). */
  readonly firstInteractionMs: number | null;
  readonly firstInteractionType: string | null;
  /** Window focus changes: [timeStamp, 1 focus | 0 blur]. */
  readonly focusChanges: number[][];
  /** Visibility changes: [timeStamp, 1 visible | 0 hidden]. */
  readonly visibilityChanges: number[][];
  /** Trusted and untrusted (script-dispatched) events by type. */
  readonly eventCounts: Record<string, { trusted: number; untrusted: number }>;
}

export const pageActivityCollector = behaviorCollector<PageActivityRaw>(
  'behavior.page-activity',
  { limit: LIMITS.marks },
  async (ctx) => {
    const recorder = recorderFor(ctx.env.global, ctx.env.now());
    return {
      firstInteractionMs: recorder.firstInteraction?.t ?? null,
      firstInteractionType: recorder.firstInteraction?.type ?? null,
      focusChanges: recorder.focus.rows().map((row) => [...row]),
      visibilityChanges: recorder.visibility.rows().map((row) => [...row]),
      eventCounts: JSON.parse(JSON.stringify(recorder.counts)) as PageActivityRaw['eventCounts'],
    };
  },
);
