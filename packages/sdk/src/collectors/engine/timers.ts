import { finiteOrNull } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

const SAMPLES = 50;
const MAX_SPIN_MS = 25;

/** Raw timer characteristics (registry: engine.timers, catalog J5). Statistical. */
export interface TimersRaw {
  /** Successive distinct non-zero `performance.now()` steps (ms), up to params.samples. */
  readonly steps: number[];
  /** Smallest step observed: the timer resolution (clamping, jitter). */
  readonly minStepMs: number | null;
  readonly crossOriginIsolated: boolean | null;
  readonly sharedArrayBuffer: boolean;
  readonly timeOrigin: number | null;
  /** `timeOrigin + now() - Date.now()` in ms: drift between the monotonic and wall clocks. */
  readonly clockOffsetMs: number | null;
}

export const timersCollector: Collector<TimersRaw> = {
  id: 'engine.timers',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 500,
  params: { samples: SAMPLES, maxSpinMs: MAX_SPIN_MS },
  supports: (env) => typeof readProp(readProp(env.global, 'performance'), 'now') === 'function',
  async collect({ env }) {
    const performance = readProp(env.global, 'performance') as Performance;
    const now = () => performance.now();
    const steps: number[] = [];
    const deadline = now() + MAX_SPIN_MS;
    let last = now();
    while (steps.length < SAMPLES) {
      const current = now();
      if (current !== last) {
        steps.push(current - last);
        last = current;
      }
      if (current > deadline) break;
    }
    const timeOrigin = finiteOrNull(readProp(performance, 'timeOrigin'));
    return {
      steps,
      minStepMs: steps.length > 0 ? Math.min(...steps) : null,
      crossOriginIsolated:
        typeof readProp(env.global, 'crossOriginIsolated') === 'boolean'
          ? (readProp(env.global, 'crossOriginIsolated') as boolean)
          : null,
      sharedArrayBuffer: typeof readProp(env.global, 'SharedArrayBuffer') === 'function',
      timeOrigin,
      clockOffsetMs: timeOrigin === null ? null : timeOrigin + now() - Date.now(),
    };
  },
};
