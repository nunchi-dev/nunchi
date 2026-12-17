import { settle, waitBudget } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';
import { integerLoop } from '../../workers/bench-loop.js';
import { MAX_STACK_DEPTH, overflowStack } from './errors.js';

const ITERATIONS = 400_000;
const WORKER_ITERATIONS = 2_000_000;
const MAX_WORKERS = 8;
/** Upper bound for the worker rounds, loading and warm-up included. */
const WORKER_TIMEOUT_MS = 3000;

/** One micro-benchmark: wall time of a fixed amount of work. */
export interface BenchResult {
  readonly name: string;
  readonly ms: number;
}

/** Raw relative micro-benchmarks (registry: engine.microbench, catalog J6). Statistical. */
export interface MicrobenchRaw {
  readonly ops: BenchResult[];
  /**
   * Depth a function recursing into itself reached before the engine threw (stack overflow);
   * `null` when nothing was thrown within params.maxStackDepth calls. It varies with the stack
   * already in use and with JIT state, which is why engine.errors does not record it.
   */
  readonly stackDepth: number | null;
  /**
   * Wall time for k workers running the same loop concurrently (window only): it stays flat up to
   * the number of cores actually available, then grows.
   */
  readonly workerScaling: Array<{ readonly workers: number; readonly ms: number }> | null;
  /**
   * Error of the worker rounds as thrown, or `TimeoutError` when they did not finish within the
   * wait the collector's time limit left, or were not started because no time was left
   * (`message` says which).
   */
  readonly workerError: SignalError | null;
}

function time(now: () => number, run: () => unknown): number {
  const started = now();
  run();
  return now() - started;
}

const OPS: ReadonlyArray<readonly [string, () => unknown]> = [
  ['int', () => integerLoop(ITERATIONS)],
  [
    'float',
    () => {
      let x = 1.000001;
      for (let i = 0; i < ITERATIONS; i++) x = x * 1.0000001 + 1e-9;
      return x;
    },
  ],
  [
    'memory',
    () => {
      const data = new Int32Array(1 << 20);
      let sum = 0;
      for (let i = 0; i < ITERATIONS; i++) {
        const index = (i * 4099) & (data.length - 1);
        data[index] = (data[index] ?? 0) + i;
        sum += data[index] ?? 0;
      }
      return sum;
    },
  ],
  [
    'regex',
    () => {
      const text = 'nunchi-fingerprint-0123456789 '.repeat(200);
      let count = 0;
      for (let i = 0; i < 50; i++) count += text.match(/[a-z]+-\d{3,}/g)?.length ?? 0;
      return count;
    },
  ],
  [
    'string',
    () => {
      let text = '';
      for (let i = 0; i < 20_000; i++) text += String.fromCharCode(97 + (i % 26));
      return text.split('').reverse().join('').length;
    },
  ],
];

const named = (name: string, message: string) => Object.assign(new Error(message), { name });

function benchUrl(): string {
  return new URL('../../workers/bench.js', import.meta.url).href;
}

async function workerScaling(
  scope: object,
  now: () => number,
  signal: AbortSignal,
  deadlineMs: number,
): Promise<Array<{ workers: number; ms: number }>> {
  const WorkerCtor = readProp(scope, 'Worker') as typeof Worker | undefined;
  if (typeof WorkerCtor !== 'function') throw new Error('Worker is not available');
  const cores = Number(readProp(readProp(scope, 'navigator'), 'hardwareConcurrency')) || 4;
  const counts = [...new Set([1, 2, 4, Math.min(cores, MAX_WORKERS)])]
    .filter((k) => k <= MAX_WORKERS)
    .sort((a, b) => a - b);
  const pool: Worker[] = [];
  let sequence = 0;
  const run = (worker: Worker, iterations: number) =>
    new Promise<void>((resolve, reject) => {
      sequence += 1;
      const id = `b${sequence}`;
      worker.onmessage = (event: MessageEvent) => {
        if ((event.data as { id?: string } | null)?.id === id) resolve();
      };
      worker.onerror = (event: ErrorEvent) => {
        event.preventDefault();
        reject(named('WorkerError', event.message || 'bench worker failed'));
      };
      worker.postMessage({ type: 'nunchi:bench', id, iterations });
    });
  const rounds = async () => {
    const largest = counts[counts.length - 1] ?? 1;
    for (let i = 0; i < largest; i++) {
      pool.push(new WorkerCtor(benchUrl(), { type: 'module', name: 'nunchi-bench' }));
    }
    await Promise.all(pool.map((worker) => run(worker, 1000))); // load and warm up
    const out: Array<{ workers: number; ms: number }> = [];
    for (const k of counts) {
      const started = now();
      await Promise.all(pool.slice(0, k).map((worker) => run(worker, WORKER_ITERATIONS)));
      out.push({ workers: k, ms: now() - started });
    }
    return out;
  };
  let onAbort: () => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<never>((_, reject) => {
    onAbort = () => reject(named('AbortError', 'the benchmark was aborted'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () => reject(named('TimeoutError', 'bench worker timed out')),
      Math.max(0, deadlineMs),
    );
  });
  try {
    return await Promise.race([ended, rounds()]);
  } finally {
    // Whatever still runs in them.
    for (const worker of pool) worker.terminate();
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

export const microbenchCollector: Collector<MicrobenchRaw> = {
  id: 'engine.microbench',
  version: 1,
  tier: 'T1',
  stability: 'V',
  cost: 'medium',
  contexts: ['window', 'worker'],
  timeoutMs: 4000,
  phase: 't2',
  params: {
    ops: OPS.map(([name]) => name),
    iterations: ITERATIONS,
    workerIterations: WORKER_ITERATIONS,
    maxWorkers: MAX_WORKERS,
    maxStackDepth: MAX_STACK_DEPTH,
  },
  supports: (env) => typeof readProp(readProp(env.global, 'performance'), 'now') === 'function',
  async collect({ env, context, signal, deadline }) {
    const ops = OPS.map(([name, run]) => ({ name, ms: time(env.now, run) }));
    const stackDepth = overflowStack().depth;
    if (context !== 'window') return { ops, stackDepth, workerScaling: null, workerError: null };
    // The workers get what is left of the limit after the loops, WORKER_TIMEOUT_MS at most. With
    // a fixed 3 s, loops that took over 1 s on a slow device ran the collector into its limit of
    // 4 s, and the runner dropped the loops' times with the workers' (#59).
    const budget = waitBudget(deadline, env.now, WORKER_TIMEOUT_MS);
    const scaling =
      budget === 0
        ? {
            ok: false as const,
            error: { name: 'TimeoutError', message: 'no time was left for the worker rounds' },
          }
        : await settle(
            workerScaling(env.global, env.now, signal, budget),
            // A safety net past the workers' own timer, still inside DEADLINE_MARGIN_MS.
            budget + 50,
            'workerScaling',
          );
    return {
      ops,
      stackDepth,
      workerScaling: scaling.ok ? scaling.value : null,
      workerError: scaling.ok ? null : scaling.error,
    };
  },
};
