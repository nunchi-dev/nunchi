import { finiteOrNull } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';
import { distinct, forgetRecorder, POINTER_KINDS, recorderFor } from '../behavior/recorder.js';

/**
 * Raw touch and pointer characteristics (registry: hw.pointer, catalog H3), derived from the
 * events the behaviour recorder saw after the first interaction.
 */
export interface PointerRaw {
  readonly maxTouchPoints: number | null;
  /** Events seen per pointer kind (mouse, pen, touch, other). */
  readonly pointerKinds: Record<string, number>;
  /** Distinct pressure, contact width and height values (sorted, at most 32 each). */
  readonly pressureValues: number[];
  readonly contactWidths: number[];
  readonly contactHeights: number[];
  readonly tiltSeen: boolean;
  /**
   * Intervals between coalesced pointer samples (ms, at most 256): the device polling rate
   * (125, 500 or 1000 Hz mice).
   */
  readonly coalescedIntervalsMs: number[];
}

export const pointerCollector: Collector<PointerRaw> = {
  id: 'hw.pointer',
  version: 1,
  tier: 'T2',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  supports: (env) => typeof readProp(env.global, 'PointerEvent') === 'function',
  observe: (env) => {
    recorderFor(env.global, env.now());
  },
  unobserve: (env) => forgetRecorder(env.global),
  async collect({ env }) {
    const recorder = recorderFor(env.global, env.now());
    const rows = recorder.pointer.rows();
    const kinds = [...POINTER_KINDS, 'other'];
    return {
      maxTouchPoints: finiteOrNull(readProp(readProp(env.global, 'navigator'), 'maxTouchPoints')),
      pointerKinds: Object.fromEntries(
        kinds.map((kind, i) => [kind, rows.filter((row) => row[7] === i).length]),
      ),
      pressureValues: distinct(
        rows.map((row) => row[8] ?? Number.NaN),
        32,
      ),
      contactWidths: distinct(
        rows.map((row) => row[11] ?? Number.NaN),
        32,
      ),
      contactHeights: distinct(
        rows.map((row) => row[12] ?? Number.NaN),
        32,
      ),
      tiltSeen: rows.some((row) => (row[9] ?? 0) !== 0 || (row[10] ?? 0) !== 0),
      coalescedIntervalsMs: recorder.coalescedIntervals
        .rows()
        .slice(-256)
        .map((row) => row[0] ?? 0),
    };
  },
};
