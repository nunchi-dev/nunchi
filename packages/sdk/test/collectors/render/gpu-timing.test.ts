import { describe, expect, it } from 'vitest';
import {
  GPU_TIMING_PARAMS,
  gpuTimingCollector,
  timerResolution,
} from '../../../src/collectors/render/gpuTiming.js';
import { BlobSink } from '../../../src/core/blobs.js';
import { skipReason } from '../../../src/core/runner.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

interface Calls {
  draws: number[];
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
    },
    getExtension: (name: string) =>
      name === 'WEBGL_lose_context' ? { loseContext: () => calls.lost++ } : null,
  };
  return new Proxy(known, {
    get: (target, key: string) => (key in target ? target[key] : () => undefined),
  });
}

function fakeGpu(calls: Calls, workgroups: number) {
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
  return { requestAdapter: async () => ({ requestDevice: async () => device }) };
}

function browser(calls: Calls, options: { gl?: boolean; gpu?: boolean } = {}) {
  const gl = options.gl ?? true;
  return {
    WebGL2RenderingContext: gl ? function WebGL2RenderingContext() {} : undefined,
    document: {
      createElement: () => ({
        getContext: (kind: string) => (gl && kind === 'webgl2' ? fakeGl(calls) : null),
      }),
    },
    navigator:
      options.gpu === false ? {} : { gpu: fakeGpu(calls, GPU_TIMING_PARAMS.atomic.workgroups) },
  };
}

const fresh = (): Calls => ({ draws: [], lost: 0, dispatches: 0, destroyed: 0 });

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
    const { points, rounds, warmup } = GPU_TIMING_PARAMS.drawnapart;
    const [drawn, atomic] = raw.traces;
    expect(drawn).toMatchObject({
      method: 'drawnapart-webgl2',
      error: null,
      timer: 'performance.now',
    });
    expect(drawn?.iterations).toBe(points * rounds);
    expect(calls.draws.slice(0, points + 1)).toEqual([...Array(points).keys(), 0]);
    expect(calls.draws).toHaveLength(warmup + points * rounds);
    expect(drawn?.ordersSha256).toBeNull();
    const samples = blobs.get(drawn?.samplesSha256 ?? '');
    expect(samples?.mediaType).toBe('application/vnd.nunchi.f32le');
    expect(samples?.data.byteLength).toBe(points * rounds * 4);

    const { workgroups, rounds: dispatches, warmup: atomicWarmup } = GPU_TIMING_PARAMS.atomic;
    expect(atomic).toMatchObject({ method: 'atomic-increment-webgpu', error: null });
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
