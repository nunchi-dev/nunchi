import { describe, expect, it } from 'vitest';
import {
  GPU_TIMING_PARAMS,
  gpuTimingCollector,
  nextIterations,
  targetDrawMs,
  timerResolution,
} from '../../../src/collectors/render/gpuTiming.js';
import { BlobSink } from '../../../src/core/blobs.js';
import { skipReason } from '../../../src/core/runner.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

interface Calls {
  draws: number[];
  /** Every u_stall the collector set: 0 and the stall for each calibration measurement. */
  stalls: number[];
  /** With `drawCost`: the clock that a pixel read (the end of a draw) advances. */
  clock?: number;
  /** Milliseconds a draw takes with the current stall. */
  drawCost?: (stall: number) => number;
  lost: number;
  dispatches: number;
  destroyed: number;
}

/** A WebGL2 context whose every method is a no-op, but for the ones the collector reads. */
function fakeGl(calls: Calls) {
  const known: Record<string, unknown> = {
    createShader: () => ({}),
    createProgram: () => ({}),
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: (_program: unknown, name: string) => ({ name }),
    uniform1i: (location: { name: string }, value: number) => {
      if (location.name === 'u_target') calls.draws.push(value);
      if (location.name === 'u_stall') calls.stalls.push(value);
    },
    readPixels: () => {
      if (calls.drawCost)
        calls.clock = (calls.clock ?? 0) + calls.drawCost(calls.stalls.at(-1) ?? 0);
    },
    getExtension: (name: string) =>
      name === 'WEBGL_lose_context' ? { loseContext: () => calls.lost++ } : null,
  };
  return new Proxy(known, {
    get: (target, key: string) => (key in target ? target[key] : () => undefined),
  });
}

function fakeGpu(calls: Calls, workgroups: number, hang = false) {
  const device = {
    createBuffer: () => ({
      mapAsync: async () => undefined,
      getMappedRange: () => {
        // Workgroups took their tickets in reverse order.
        const tickets = new Uint32Array(workgroups);
        tickets.forEach((_, i) => {
          tickets[i] = workgroups - 1 - i;
        });
        return tickets.buffer;
      },
      unmap: () => undefined,
    }),
    createShaderModule: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => undefined,
        setBindGroup: () => undefined,
        dispatchWorkgroups: () => calls.dispatches++,
        end: () => undefined,
      }),
      copyBufferToBuffer: () => undefined,
      finish: () => ({}),
    }),
    queue: { writeBuffer: () => undefined, submit: () => undefined },
    destroy: () => calls.destroyed++,
  };
  return {
    requestAdapter: async () => ({
      requestDevice: () => (hang ? new Promise<never>(() => undefined) : Promise.resolve(device)),
    }),
  };
}

function browser(
  calls: Calls,
  options: { gl?: boolean; gpu?: boolean; hang?: boolean; hidden?: () => boolean } = {},
) {
  const gl = options.gl ?? true;
  const hidden = options.hidden ?? (() => false);
  return {
    WebGL2RenderingContext: gl ? function WebGL2RenderingContext() {} : undefined,
    document: {
      get hidden() {
        return hidden();
      },
      createElement: () => ({
        getContext: (kind: string) => (gl && kind === 'webgl2' ? fakeGl(calls) : null),
      }),
    },
    navigator:
      options.gpu === false
        ? {}
        : { gpu: fakeGpu(calls, GPU_TIMING_PARAMS.atomic.workgroups, options.hang) },
  };
}

const fresh = (): Calls => ({ draws: [], stalls: [], lost: 0, dispatches: 0, destroyed: 0 });

describe('render.gpu-timing', () => {
  it('runs only in research mode', () => {
    const env = fakeEnvironment(browser(fresh()));
    const options = { env, context: 'window' as const, grantedPermissions: [] };
    expect(skipReason(gpuTimingCollector, { ...options, consentTier: 'T3' })).toBe('consent');
    expect(skipReason(gpuTimingCollector, { ...options, consentTier: 'T4' })).toBeNull();
  });

  it('times each stalled vertex in turn and each dispatch, then releases the GPU', async () => {
    const calls = fresh();
    const blobs = new BlobSink();
    const raw = await gpuTimingCollector.collect(
      fakeContext(browser(calls), { tickMs: 0.25, blobs, consentTier: 'T4' }),
    );
    const { points, rounds, warmup, stallIterations } = GPU_TIMING_PARAMS.drawnapart;
    const [drawn, atomic] = raw.traces;
    expect(drawn).toMatchObject({
      method: 'drawnapart-webgl2',
      error: null,
      timer: 'performance.now',
    });
    // Every draw reads 0.25 ms on this clock, under the 4 ms target (16 steps of 0.25 ms): after
    // the warm-up, the calibration raises the stall to its maximum. Each round probes vertex 0
    // without the stall (0) and with it; the first stall is set for the warm-up.
    expect(calls.stalls).toEqual([
      4096,
      ...[4096, 32_768, 262_144, stallIterations.max].flatMap((stall) => [0, stall]),
    ]);
    expect(drawn?.stallIterations).toBe(stallIterations.max);
    const probes = warmup + (calls.stalls.length - 1) * stallIterations.probes;
    expect(calls.draws.slice(0, probes)).toEqual(Array(probes).fill(0));
    const timed = calls.draws.slice(probes);
    expect(drawn?.iterations).toBe(points * rounds);
    expect(timed.slice(0, points + 1)).toEqual([...Array(points).keys(), 0]);
    expect(timed).toHaveLength(warmup + points * rounds);
    expect(drawn?.ordersSha256).toBeNull();
    const samples = blobs.get(drawn?.samplesSha256 ?? '');
    expect(samples?.mediaType).toBe('application/vnd.nunchi.f32le');
    expect(samples?.data.byteLength).toBe(points * rounds * 4);

    const { workgroups, rounds: dispatches, warmup: atomicWarmup } = GPU_TIMING_PARAMS.atomic;
    expect(atomic).toMatchObject({
      method: 'atomic-increment-webgpu',
      error: null,
      stallIterations: null,
    });
    expect(atomic?.iterations).toBe(dispatches);
    expect(calls.dispatches).toBe(atomicWarmup + dispatches);
    const orders = blobs.get(atomic?.ordersSha256 ?? '');
    const tickets = new Float32Array(orders?.data.slice().buffer ?? new ArrayBuffer(0));
    expect(tickets).toHaveLength(workgroups * dispatches);
    expect(tickets[0]).toBe(workgroups - 1);

    expect(calls.lost).toBe(1);
    expect(calls.destroyed).toBe(1);
    expect(raw.crossOriginIsolated).toBe(false);
    expect(raw.charging).toBeNull();
  });

  it('says which API is missing and keeps the other trace', async () => {
    const calls = fresh();
    const raw = await gpuTimingCollector.collect(
      fakeContext(browser(calls, { gpu: false }), { tickMs: 0.25 }),
    );
    expect(raw.traces[0]?.error).toBeNull();
    expect(raw.traces[1]).toMatchObject({
      error: { name: 'NotSupportedError' },
      iterations: 0,
      samplesSha256: null,
    });
  });

  it('stops a trace short at the time budget without calling it an error', async () => {
    const calls = fresh();
    // The fake clock moves 50 ms per read: the budget ends after a few draws.
    const raw = await gpuTimingCollector.collect(fakeContext(browser(calls), { tickMs: 50 }));
    const [drawn, atomic] = raw.traces;
    expect(drawn?.error).toBeNull();
    expect(drawn?.iterations).toBeGreaterThan(0);
    const { points, rounds } = GPU_TIMING_PARAMS.drawnapart;
    expect(drawn?.iterations).toBeLessThan(points * rounds);
    expect(atomic?.iterations).toBe(0);
    expect(calls.lost).toBe(1);
  });

  it('aims a draw at 16 timer steps within 1 to 8 ms, and scales the stall toward it', () => {
    expect(targetDrawMs(0.005)).toBe(1);
    expect(targetDrawMs(0.1)).toBeCloseTo(1.6);
    expect(targetDrawMs(1)).toBe(8);
    expect(targetDrawMs(null)).toBe(8);
    // Below the timer's step (0 ms): ×8. Otherwise by target / median. Capped at max.
    expect(nextIterations(4096, 0, 8)).toBe(32_768);
    // Close to the target: ×1.25 at least, so a draw ends near 8 ms, not near 16.
    expect(nextIterations(4096, 7, 8)).toBe(5120);
    expect(nextIterations(4096, 2, 8)).toBe(16_384);
    expect(nextIterations(524_288, 0, 8)).toBe(GPU_TIMING_PARAMS.drawnapart.stallIterations.max);
  });

  /** A context whose clock moves only by the draws' cost (and 1 µs per read). */
  const costed = (calls: Calls, drawCost: (stall: number) => number) => {
    calls.drawCost = drawCost;
    const ctx = fakeContext(browser(calls), { consentTier: 'T4' });
    const now = () => {
      calls.clock = (calls.clock ?? 0) + 0.001;
      return calls.clock;
    };
    return { ...ctx, env: { ...ctx.env, now } };
  };

  it('stops at the calibration once the stall itself reaches the target', async () => {
    const calls = fresh();
    // 1 ms of overhead, and 10 ms of stall at the start value: over the 8 ms target at once.
    // The first reading is confirmed three more times before calibration ends.
    const raw = await gpuTimingCollector.collect(costed(calls, (stall) => 1 + (stall / 4096) * 10));
    const { start } = GPU_TIMING_PARAMS.drawnapart.stallIterations;
    expect(calls.stalls).toEqual([start, 0, start, 0, start, 0, start, 0, start]);
    expect(raw.traces[0]?.stallIterations).toBe(start);
  });

  it('does not take a draw overhead over the target for the stall (review 4 of #118)', async () => {
    const calls = fresh();
    // A busy machine: 20 ms per draw whatever the stall, and 0.1 ms per 4096 iterations on top.
    // The whole draw passes the target (1 ms on this fine clock) at the start value; the stall
    // does not. Calibration used to stop there.
    const raw = await gpuTimingCollector.collect(costed(calls, (stall) => 20 + stall / 40_960));
    const { start } = GPU_TIMING_PARAMS.drawnapart.stallIterations;
    const stall = raw.traces[0]?.stallIterations ?? 0;
    expect(stall).toBeGreaterThanOrEqual(8 * start);
    // ×8, then by target over reading: it ends near 1 ms of stall, not far beyond.
    expect(stall).toBeLessThanOrEqual(16 * start);
  });

  it('keeps its own time cap when the context gives no deadline', async () => {
    const calls = fresh();
    // No deadline (Infinity): 50 ms per read still ends the trace at params.maxDurationMs.
    const raw = await gpuTimingCollector.collect(
      fakeContext(browser(calls), { tickMs: 50, deadline: Number.NaN }),
    );
    expect(raw.durationMs).toBeLessThan(GPU_TIMING_PARAMS.maxDurationMs + 1000);
    expect(raw.traces[0]?.iterations).toBeGreaterThan(0);
  });

  it('does not start in a hidden page', async () => {
    const calls = fresh();
    await expect(
      gpuTimingCollector.collect(fakeContext(browser(calls, { hidden: () => true }), {})),
    ).rejects.toMatchObject({ name: 'InvalidStateError' });
    expect(calls.draws).toEqual([]);
    expect(calls.dispatches).toBe(0);
  });

  it('keeps what it took when the page goes hidden, and starts no further trace', async () => {
    const calls = fresh();
    let hidden = false;
    const raw = await gpuTimingCollector.collect(
      fakeContext(
        browser(calls, {
          // Hidden once 40 draws (calibration included) were made.
          hidden: () => {
            hidden ||= calls.draws.length >= 40;
            return hidden;
          },
        }),
        { tickMs: 0.25 },
      ),
    );
    const [drawn, atomic] = raw.traces;
    expect(drawn?.error).toMatchObject({ name: 'InvalidStateError' });
    expect(drawn?.iterations).toBeGreaterThan(0);
    expect(drawn?.samplesSha256).not.toBeNull();
    expect(atomic).toMatchObject({ error: { name: 'InvalidStateError' }, iterations: 0 });
    expect(calls.dispatches).toBe(0);
    expect(calls.lost).toBe(1);
  });

  it('gives up on a WebGPU device that does not answer, with TimeoutError', async () => {
    const calls = fresh();
    const raw = await gpuTimingCollector.collect(
      fakeContext(browser(calls, { gl: false, hang: true }), { tickMs: 0.25 }),
    );
    expect(raw.traces[1]).toMatchObject({ error: { name: 'TimeoutError' }, iterations: 0 });
  });

  it('measures the timer step', () => {
    let clock = 0;
    let reads = 0;
    // Moves by 0.1 ms every third read.
    const now = () => {
      reads++;
      if (reads % 3 === 0) clock += 0.1;
      return clock;
    };
    expect(timerResolution(now)).toBeCloseTo(0.1);
    expect(timerResolution(() => 1, 2, 10)).toBeNull();
  });
});
