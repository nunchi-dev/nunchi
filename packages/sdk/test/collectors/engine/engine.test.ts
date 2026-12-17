import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextConsistencyCollector } from '../../../src/collectors/engine/context-consistency.js';
import { type ErrorsRaw, errorsCollector } from '../../../src/collectors/engine/errors.js';
import { esFeaturesCollector } from '../../../src/collectors/engine/es-features.js';
import { lieDetectionCollector } from '../../../src/collectors/engine/lie-detection.js';
import { mathCollector } from '../../../src/collectors/engine/math.js';
import { microbenchCollector } from '../../../src/collectors/engine/microbench.js';
import { timersCollector } from '../../../src/collectors/engine/timers.js';
import { wasmCollector } from '../../../src/collectors/engine/wasm.js';
import { phaseOf } from '../../../src/core/scheduler.js';
import { fakeContext } from '../../fake-env.js';

describe('engine.math', () => {
  it('evaluates the 32 adapter expressions and the NaN sign byte of the CPU', async () => {
    const raw = await mathCollector.collect(fakeContext({ Math }));
    const expressions = mathCollector.params?.expressions as Record<string, string>;
    const ids = Object.keys(expressions);
    expect(ids).toHaveLength(32);
    expect(ids.filter((id) => id.startsWith('fpjs.'))).toHaveLength(24);
    expect(ids.filter((id) => id.startsWith('thumbmark.'))).toHaveLength(8);
    expect(Object.keys(raw.results)).toEqual(ids);
    // FingerprintJS's literal and the shorter spelling in the code are the same double.
    expect(expressions['fpjs.acos']).toBe('(M.acos || fb)(0.123124234234234242)');
    expect(Number('0.123124234234234242')).toBe(0.12312423423423424);
    expect(raw.results['fpjs.acos']).toBe(Math.acos(Number('0.123124234234234242')));
    expect(raw.results['fpjs.tan']).toBe(Math.tan(-1e300));
    expect(raw.results['fpjs.sinhPf']).toBe(Math.exp(1) - 1 / Math.exp(1) / 2);
    expect(raw.results['thumbmark.largeSin']).toBe(Math.sin(1e20));
    expect(raw.results['thumbmark.cos']).toBeCloseTo(0, 10);
    expect([127, 255]).toContain(raw.nanSignByte);
    expect([127, 255]).toContain(raw.nanSignByteFloat64);
  });

  it('falls back to 0 like FingerprintJS, tags NaN and records null where an expression throws', async () => {
    const math = Object.create(Math) as Record<string, unknown>;
    for (const name of ['acosh', 'asin']) Object.defineProperty(math, name, { value: undefined });
    Object.defineProperty(math, 'cosh', { value: () => Number.NaN });
    const raw = await mathCollector.collect(fakeContext({ Math: math }));
    expect(raw.results['fpjs.acosh']).toBe(0);
    expect(raw.results['fpjs.asin']).toBe(0);
    expect(raw.results['fpjs.cosh']).toEqual({ $js: 'number', v: 'NaN' });
    expect(raw.results['thumbmark.asin']).toBeNull();
    expect(raw.results['thumbmark.acos']).toBe(Math.acos(0.5));
  });
});

describe('engine.errors', () => {
  it('captures error names and messages, stack format and the stack overflow error', async () => {
    const raw = await errorsCollector.collect(fakeContext(globalThis));
    const byProbe = new Map(raw.errors.map((entry) => [entry.probe, entry.error]));
    expect(byProbe.get('null-property')?.name).toBe('TypeError');
    expect(byProbe.get('json-parse')?.name).toBe('SyntaxError');
    expect(byProbe.get('uri-decode')?.name).toBe('URIError');
    expect(byProbe.get('regexp-syntax')?.name).toBe('SyntaxError');
    for (const [probe, error] of byProbe) expect(error, probe).not.toBeNull();
    expect(raw.stackHead?.[0]).toMatch(/probe/);
    expect(raw.recursionError).toEqual({
      name: 'RangeError',
      message: 'Maximum call stack size exceeded',
    });
    expect(raw.nativeFunctionString).toMatch(/\[native code\]/);
    expect(raw.captureStackTrace).toBe(true); // V8 in Node
  });

  it('regenerates the raw record bit for bit, whatever the call site (emulator class)', async () => {
    const run = (extraFrames: number): Promise<ErrorsRaw> =>
      extraFrames === 0 ? errorsCollector.collect(fakeContext(globalThis)) : run(extraFrames - 1);
    const first = await run(0);
    const second = await run(100);
    expect(second).toStrictEqual(first);
  });
});

describe('engine.es-features', () => {
  it('lists present built-ins by name', async () => {
    const raw = await esFeaturesCollector.collect(fakeContext(globalThis));
    expect(raw.present).toContain('Object.hasOwn');
    expect(raw.present).toContain('structuredClone');
    const bare = await esFeaturesCollector.collect(fakeContext({ RegExp }));
    expect(bare.present).not.toContain('Object.hasOwn');
  });
});

/** Every probe module validates; Module and Instance record that they were constructed. */
function fakeWebAssembly(options: { readonly compileError?: Error } = {}) {
  const constructed: string[] = [];
  class Module {
    constructor() {
      constructed.push('Module');
      if (options.compileError) throw options.compileError;
    }
  }
  class Instance {
    readonly exports = {
      madd: () => 2 ** -24,
      truncNaN: () => -2147483648,
      truncBig: () => -2147483648,
      swizzle: () => 2,
    };
    constructor() {
      constructed.push('Instance');
    }
  }
  return { constructed, global: { WebAssembly: { validate: () => true, Module, Instance } } };
}

describe('engine.wasm', () => {
  it('validates the probe modules and runs the relaxed-SIMD probes in research mode', async () => {
    const raw = await wasmCollector.collect(fakeContext(globalThis, { consentTier: 'T4' }));
    expect(raw.features).toEqual(expect.arrayContaining(['simd', 'bulk-memory', 'multi-value']));
    expect(raw.relaxedRun).toBe(raw.features.includes('relaxed-simd'));
    if (raw.relaxedRun) {
      expect(raw.relaxedError).toBeNull();
      // 0 without FMA, 2^-24 with FMA.
      expect([0, 2 ** -24]).toContain(raw.relaxed?.madd);
      expect([0, 17, 2]).toContain(raw.relaxed?.swizzle);
    }
  });

  it('compiles nothing below research mode: a CSP without wasm-unsafe-eval would report it', async () => {
    for (const consentTier of ['T1', 'T3'] as const) {
      const wasm = fakeWebAssembly();
      const raw = await wasmCollector.collect(fakeContext(wasm.global, { consentTier }));
      expect(raw.features, consentTier).toContain('relaxed-simd');
      expect(wasm.constructed, consentTier).toEqual([]);
      expect(raw, consentTier).toMatchObject({
        relaxedRun: false,
        relaxed: null,
        relaxedError: null,
      });
    }
    const wasm = fakeWebAssembly();
    const raw = await wasmCollector.collect(fakeContext(wasm.global, { consentTier: 'T4' }));
    expect(wasm.constructed).toEqual(['Module', 'Instance']);
    expect(raw).toMatchObject({
      relaxedRun: true,
      relaxed: { madd: 2 ** -24, truncNaN: -2147483648, truncBig: -2147483648, swizzle: 2 },
      relaxedError: null,
    });
  });

  it('records a blocked compile in research mode as run, with the error', async () => {
    const blocked = Object.assign(new Error('blocked by CSP'), { name: 'CompileError' });
    const wasm = fakeWebAssembly({ compileError: blocked });
    const raw = await wasmCollector.collect(fakeContext(wasm.global, { consentTier: 'T4' }));
    expect(wasm.constructed).toEqual(['Module']);
    expect(raw).toMatchObject({
      relaxedRun: true,
      relaxed: null,
      relaxedError: { name: 'CompileError', message: 'blocked by CSP' },
    });
  });

  it('builds every probe module as a valid WebAssembly header', () => {
    expect(wasmCollector.params?.features).toHaveLength(15);
  });
});

/**
 * A window whose requestAnimationFrame calls back 16 ms later with the next of `stamps`, and never
 * again once they are used up.
 */
function animationFrames(stamps: readonly number[]) {
  const requested: number[] = [];
  const cancelled: unknown[] = [];
  const global = {
    performance,
    requestAnimationFrame(callback: (time: number) => void): number {
      const time = stamps[requested.length];
      requested.push(requested.length + 1);
      if (time !== undefined) setTimeout(() => callback(time), 16);
      return requested.length;
    },
    cancelAnimationFrame(handle: unknown): void {
      cancelled.push(handle);
    },
  };
  return { global, requested, cancelled };
}

describe('engine.timers', () => {
  it('samples frames outside t1', () => {
    // Waiting for frames in t1 kept the phase open past the 1.5 s completion criterion on a busy
    // page (timing.spec on the whole W1 stack), and the intervals timed the SDK's own work.
    expect(phaseOf(timersCollector)).toBe('t3');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('measures distinct clock steps', async () => {
    const raw = await timersCollector.collect(fakeContext(globalThis));
    expect(raw.steps.length).toBeGreaterThan(0);
    expect(raw.minStepMs).toBeGreaterThan(0);
    expect(raw.sharedArrayBuffer).toBe(true);
    expect(raw.frameIntervalsMs).toBeNull(); // Node has no requestAnimationFrame
  });

  it('records the intervals between eleven animation frames in order, as measured', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // 60 Hz with one dropped frame, then a frame more than needed.
    const stamps = [
      1000.1, 1016.8, 1033.4, 1050.1, 1083.5, 1100.2, 1116.8, 1133.5, 1150.2, 1166.8, 1183.5,
      1200.2,
    ];
    const frames = animationFrames(stamps);
    const pending = timersCollector.collect(fakeContext(frames.global));
    await vi.advanceTimersByTimeAsync(11 * 16);
    const raw = await pending;
    const differences = stamps.slice(1, 11).map((time, i) => time - (stamps[i] as number));
    expect(raw.frameIntervalsMs).toEqual(differences);
    expect(raw.frameIntervalsMs?.[3]).toBe(1083.5 - 1050.1);
    expect(frames.requested).toHaveLength(11);
    expect(frames.cancelled).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('records no frame intervals in workers or without requestAnimationFrame', async () => {
    const frames = animationFrames([0, 16, 33]);
    const worker = await timersCollector.collect(fakeContext(frames.global, { context: 'worker' }));
    expect(worker.frameIntervalsMs).toBeNull();
    expect(frames.requested).toEqual([]);
    const missing = await timersCollector.collect(fakeContext({ performance }));
    expect(missing.frameIntervalsMs).toBeNull();
  });

  it('gives up after params.maxFrameWaitMs when frames stop, cancelling the pending one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // No frame at all (a hidden tab), and frames that stop arriving.
    for (const stamps of [[], [1000, 1016.7, 1033.4]]) {
      const frames = animationFrames(stamps);
      let settled = false;
      const pending = timersCollector.collect(fakeContext(frames.global)).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(599);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).frameIntervalsMs).toBeNull();
      expect(frames.cancelled).toEqual([stamps.length + 1]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('stops waiting for frames when the run is aborted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const frames = animationFrames([]);
    const controller = new AbortController();
    let settled = false;
    const pending = timersCollector
      .collect(fakeContext(frames.global, { signal: controller.signal }))
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect((await pending).frameIntervalsMs).toBeNull();
    expect(frames.cancelled).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('engine.microbench', () => {
  it('times each operation, records the stack depth and skips worker scaling outside the window', async () => {
    const raw = await microbenchCollector.collect(
      fakeContext(globalThis, { context: 'worker', tickMs: 1 }),
    );
    expect(raw.ops.map((op) => op.name)).toEqual(['int', 'float', 'memory', 'regex', 'string']);
    // The depth at which V8 threw "Maximum call stack size exceeded", as counted.
    expect(Number.isInteger(raw.stackDepth)).toBe(true);
    expect(raw.stackDepth).toBeGreaterThan(1000);
    expect(raw.workerScaling).toBeNull();
  });
});

describe('engine.microbench, its workers', () => {
  /** Workers that never answer. */
  function benchScope(answer: (worker: BenchWorker) => void = () => undefined) {
    const workers: BenchWorker[] = [];
    class FakeWorker implements BenchWorker {
      onmessage: BenchWorker['onmessage'] = null;
      onerror: BenchWorker['onerror'] = null;
      terminated = false;
      id = '';
      constructor() {
        workers.push(this);
      }
      postMessage({ id }: { id: string }) {
        this.id = id;
        answer(this);
      }
      terminate() {
        this.terminated = true;
      }
    }
    const scope = { Worker: FakeWorker, navigator: { hardwareConcurrency: 4 }, performance };
    return { scope, workers };
  }
  interface BenchWorker {
    onmessage: ((event: { data: object }) => void) | null;
    onerror: ((event: { message: string; preventDefault(): void }) => void) | null;
    terminated: boolean;
    id: string;
  }

  it('end at once when the run is stopped, and no timer is left', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { scope, workers } = benchScope();
    const controller = new AbortController();
    const pending = microbenchCollector.collect(fakeContext(scope, { signal: controller.signal }));
    expect(workers.map(({ terminated }) => terminated)).toEqual([false, false, false, false]);
    controller.abort();
    const raw = await pending;
    expect(workers.every(({ terminated }) => terminated)).toBe(true);
    expect(raw.workerError?.name).toBe('AbortError');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('end when the time is over', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { scope, workers } = benchScope();
    const pending = microbenchCollector.collect(fakeContext(scope));
    await vi.advanceTimersByTimeAsync(3000);
    expect((await pending).workerError).toEqual({
      name: 'TimeoutError',
      message: 'bench worker timed out',
    });
    expect(workers.every(({ terminated }) => terminated)).toBe(true);
  });

  it('get only what is left of the run, and the loops keep their times (#59)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { scope, workers } = benchScope();
    const started = Date.now();
    const ctx = fakeContext(scope, { deadline: 500 });
    // A clock on which the loops took no time: the deadline leaves 400 ms after the margin.
    const pending = microbenchCollector.collect({
      ...ctx,
      env: { ...ctx.env, now: () => Date.now() - started },
    });
    await vi.advanceTimersByTimeAsync(399);
    expect(workers.some(({ terminated }) => terminated)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const raw = await pending;
    expect(raw.ops).toHaveLength(5);
    expect(raw.workerError).toEqual({ name: 'TimeoutError', message: 'bench worker timed out' });
    expect(workers.every(({ terminated }) => terminated)).toBe(true);
  });

  it('do not start when the loops took the whole run (#59)', async () => {
    const { scope, workers } = benchScope();
    const raw = await microbenchCollector.collect(fakeContext(scope, { deadline: 50 }));
    expect(raw.ops).toHaveLength(5);
    expect(raw.workerScaling).toBeNull();
    expect(raw.workerError).toEqual({
      name: 'TimeoutError',
      message: 'no time was left for the worker rounds',
    });
    expect(workers).toHaveLength(0);
  });

  it('are timed together, and end with the last round', async () => {
    const { scope, workers } = benchScope((worker) =>
      queueMicrotask(() => worker.onmessage?.({ data: { id: worker.id } })),
    );
    const raw = await microbenchCollector.collect(fakeContext(scope));
    expect(raw.workerScaling?.map((round) => round.workers)).toEqual([1, 2, 4]);
    expect(raw.workerError).toBeNull();
    expect(workers.every(({ terminated }) => terminated)).toBe(true);
  });

  it('end when one of them fails', async () => {
    const { scope, workers } = benchScope((worker) =>
      queueMicrotask(() =>
        worker.onerror?.({ message: 'no such file', preventDefault: () => undefined }),
      ),
    );
    const raw = await microbenchCollector.collect(fakeContext(scope));
    expect(raw.workerError).toEqual({ name: 'WorkerError', message: 'no such file' });
    expect(workers.every(({ terminated }) => terminated)).toBe(true);
  });
});

describe('engine.context-consistency', () => {
  it('snapshots the values other contexts are compared with', async () => {
    const raw = await contextConsistencyCollector.collect(
      fakeContext({
        navigator: {
          userAgent: 'UA',
          languages: ['ko-KR'],
          hardwareConcurrency: 8,
          userAgentData: { brands: [{ brand: 'Chromium', version: '143' }], platform: 'Windows' },
        },
        Intl,
      }),
    );
    expect(raw).toMatchObject({
      globalScope: '[object Object]',
      userAgent: 'UA',
      languages: ['ko-KR'],
      hardwareConcurrency: 8,
      uaBrands: ['Chromium/143'],
      uaPlatform: 'Windows',
      webgl: null,
      webglError: null,
    });
    expect(raw.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});

describe('engine.lie-detection', () => {
  it('flags a spoofed getter and passes a native one', async () => {
    const navigatorProto = {};
    Object.defineProperty(navigatorProto, 'hardwareConcurrency', {
      get: function hardwareConcurrency() {
        return 64;
      },
      configurable: true,
    });
    const nativeGetter = Object.getOwnPropertyDescriptor(Map.prototype, 'size')
      ?.get as () => number;
    Object.defineProperty(navigatorProto, 'userAgent', { get: nativeGetter, configurable: true });
    const scope = {
      Navigator: { prototype: navigatorProto },
      navigator: Object.create(navigatorProto),
    };
    const raw = await lieDetectionCollector.collect(fakeContext(scope));
    const byMember = new Map(raw.members.map((m) => [m.member, m]));
    const spoofed = byMember.get('Navigator.prototype.hardwareConcurrency');
    expect(spoofed).toMatchObject({ present: true, native: false, foreignReceiver: 'no-error' });
    const native = byMember.get('Navigator.prototype.userAgent');
    // Map.prototype.size stands in for a native getter: native source, throws on a foreign receiver.
    expect(native?.present).toBe(true);
    expect(native?.hasPrototype).toBe(false);
    expect(native?.foreignReceiver).toMatchObject({ name: 'TypeError' });
    expect(byMember.get('Screen.prototype.width')?.present).toBe(false);
    expect(raw.toStringNative).toBe(true);
    expect(raw.cleanFrameMismatches).toBeNull(); // no document
    expect(raw.cleanFrameError).not.toBeNull();
  });
});
