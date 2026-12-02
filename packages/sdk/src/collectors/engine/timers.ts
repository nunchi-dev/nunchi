import { attempt, finiteOrNull, type JsValue, jsNumber } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

const SAMPLES = 50;
const MAX_SPIN_MS = 25;
const FRAMES = 11;
const MAX_FRAME_WAIT_MS = 600;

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
  /**
   * Intervals (ms, jsvalue numbers) between params.frames consecutive requestAnimationFrame
   * timestamps, in the order observed and exactly as measured: the server derives the refresh rate
   * and discards dropped frames. Window only; `null` in workers, without requestAnimationFrame, or
   * when the frames do not arrive within params.maxFrameWaitMs (hidden tabs run none).
   */
  readonly frameIntervalsMs: JsValue[] | null;
}

type FrameCallback = (time: number) => void;

function frameIntervals(scope: object, signal: AbortSignal): Promise<JsValue[] | null> {
  const requestFrame = readProp(scope, 'requestAnimationFrame');
  const cancelFrame = readProp(scope, 'cancelAnimationFrame');
  if (typeof requestFrame !== 'function' || signal.aborted) return Promise.resolve(null);
  const request = requestFrame as (callback: FrameCallback) => unknown;
  return new Promise((resolve) => {
    const intervals: JsValue[] = [];
    let previous: number | undefined;
    let handle: unknown;
    let done = false;
    const finish = (value: JsValue[] | null) => {
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(value);
    };
    // The pending callback would otherwise still run, in a hidden tab once it is shown again.
    const stop = () => {
      if (done) return;
      if (typeof cancelFrame === 'function') attempt(() => cancelFrame.call(scope, handle));
      finish(null);
    };
    const onFrame: FrameCallback = (time) => {
      if (done) return;
      if (previous !== undefined) intervals.push(jsNumber(time - previous));
      previous = time;
      if (intervals.length === FRAMES - 1) finish(intervals);
      else next();
    };
    const next = () => {
      const requested = attempt(() => request.call(scope, onFrame));
      if (requested.ok) handle = requested.value;
      else finish(null);
    };
    const timer = setTimeout(stop, MAX_FRAME_WAIT_MS);
    signal.addEventListener('abort', stop, { once: true });
    next();
  });
}

export const timersCollector: Collector<TimersRaw> = {
  id: 'engine.timers',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  // The frame intervals wait for up to params.maxFrameWaitMs and need a main thread at rest: in t1
  // they timed the SDK's own work and kept t1 open. t3 starts in an idle period within 2 s.
  phase: 't3',
  timeoutMs: 1000,
  params: {
    samples: SAMPLES,
    maxSpinMs: MAX_SPIN_MS,
    frames: FRAMES,
    maxFrameWaitMs: MAX_FRAME_WAIT_MS,
  },
  supports: (env) => typeof readProp(readProp(env.global, 'performance'), 'now') === 'function',
  async collect({ env, context, signal }) {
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
    const clocks = {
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
    // Frames are timed after the spin: it blocks the main thread and would delay one.
    const frameIntervalsMs = context === 'window' ? await frameIntervals(env.global, signal) : null;
    return { ...clocks, frameIntervalsMs };
  },
};
