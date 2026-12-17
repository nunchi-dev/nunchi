import { readProp } from '../../core/read.js';
import type { CollectContext, SignalError } from '../../core/types.js';
import { emitBlob, float32LE, MEDIA_TYPE } from '../_shared/blob.js';
import {
  errorOf,
  globalFunction,
  type ParamCollector,
  slicedYield,
  stopIfAborted,
  within,
} from '../_shared/util.js';
import { GlContexts } from './webglContext.js';

/**
 * render.gpu-timing (catalog R9): tier T4, registry status `research`. It records raw timing
 * traces for the GPU timing attacks of research/gpu-webgpu-timing.md; telling devices apart from
 * them needs enrollment data and a trained classifier, which the analysis side does not have yet.
 * Research mode only: the runner starts it only when the visitor consented to tier T4.
 */

export type GpuTimingMethod =
  /**
   * WebGL2 vertex-shader stall per vertex (after Laor et al., NDSS 2022, simplified): each draw
   * stalls one vertex of `points`, in turn, and the draw is timed until a pixel read returns.
   */
  | 'drawnapart-webgl2'
  /**
   * WebGPU compute atomic scheduling (after Hohentanner et al., WiSec 2025): the first invocation
   * of each workgroup takes a ticket from one atomic counter; the ticket order shows how the GPU
   * scheduled the workgroups, and each dispatch is timed until its result is mapped.
   */
  | 'atomic-increment-webgpu';

export type GpuTimer = 'performance.now';

const VERTEX_SHADER = `#version 300 es
uniform int u_target;
uniform int u_stall;
out float v_value;
void main() {
  float value = float(gl_VertexID) * 0.001;
  if (gl_VertexID == u_target) {
    for (int i = 0; i < u_stall; i++) {
      value = fract(sin(value * 12.9898 + float(i)) * 43758.5453);
    }
  }
  v_value = value;
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in float v_value;
out vec4 color;
void main() {
  color = vec4(v_value, 0.0, 0.0, 1.0);
}`;

const ATOMIC_SHADER = `
@group(0) @binding(0) var<storage, read_write> counter: atomic<u32>;
@group(0) @binding(1) var<storage, read_write> order: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) local: u32) {
  if (local == 0u) {
    order[group.x] = atomicAdd(&counter, 1u);
  }
}`;

/** Registry `params` of render.gpu-timing. */
export const GPU_TIMING_PARAMS = Object.freeze({
  methods: ['drawnapart-webgl2', 'atomic-increment-webgpu'] as readonly GpuTimingMethod[],
  /** Every method stops once the collection ran this long; the rest of a trace is not taken. */
  maxDurationMs: 6000,
  drawnapart: {
    points: 16,
    stallIterations: 4096,
    rounds: 16,
    warmup: 4,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
  },
  atomic: { workgroups: 256, workgroupSize: 64, rounds: 16, warmup: 2, shader: ATOMIC_SHADER },
});

export interface GpuTimingTrace {
  readonly method: GpuTimingMethod;
  /** Why the trace is empty or short: as thrown, or `NotSupportedError` for a missing API. */
  readonly error: SignalError | null;
  /** Timed draws or dispatches in the samples blob (warm-up runs left out). */
  readonly iterations: number;
  readonly timer: GpuTimer;
  /** Smallest step of the timer observed before the trace, in milliseconds. */
  readonly timerResolutionMs: number | null;
  /**
   * Durations in milliseconds as an `application/vnd.nunchi.f32le` blob, in the order taken. For
   * drawnapart-webgl2 the stalled vertex of sample i is i mod params.drawnapart.points.
   */
  readonly samplesSha256: string | null;
  /**
   * atomic-increment-webgpu only: the ticket each workgroup took, per dispatch, as f32le (exact
   * integers): `iterations` × params.atomic.workgroups values. Null for the other method.
   */
  readonly ordersSha256: string | null;
}

/** Raw value of render.gpu-timing. */
export interface GpuTimingRaw {
  readonly traces: readonly GpuTimingTrace[];
  readonly crossOriginIsolated: boolean;
  /** `BatteryManager.charging` (it shifts GPU clocks) where the browser has getBattery. */
  readonly charging: boolean | null;
  readonly durationMs: number;
}

/** The smallest change of `now()` seen in a few tries, or null if it did not move. */
export function timerResolution(now: () => number, tries = 5, spins = 100_000): number | null {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < tries; attempt++) {
    const start = now();
    for (let spin = 0; spin < spins; spin++) {
      const next = now();
      if (next !== start) {
        best = Math.min(best, next - start);
        break;
      }
    }
  }
  return Number.isFinite(best) ? best : null;
}

interface Trace {
  readonly samples: number[];
  readonly orders?: number[];
}

const contexts = new GlContexts();
const devices = new Set<GPUDevice>();

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('createShader returned null');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`shader did not compile: ${gl.getShaderInfoLog(shader) ?? ''}`);
  }
  return shader;
}

async function drawnApart(ctx: CollectContext, stopAt: number): Promise<Trace> {
  const opened = contexts.create(ctx.env.global, 'webgl2', {
    antialias: false,
    depth: false,
    preserveDrawingBuffer: false,
  });
  if (!opened) throw Object.assign(new Error('no WebGL2 context'), { name: 'NotSupportedError' });
  const gl = opened.gl as WebGL2RenderingContext;
  try {
    const { points, stallIterations, rounds, warmup } = GPU_TIMING_PARAMS.drawnapart;
    const program = gl.createProgram();
    if (!program) throw new Error('createProgram returned null');
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`program did not link: ${gl.getProgramInfoLog(program) ?? ''}`);
    }
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'u_stall'), stallIterations);
    const target = gl.getUniformLocation(program, 'u_target');
    const pixel = new Uint8Array(4);
    const pause = slicedYield(ctx.signal, ctx.env.now);
    const samples: number[] = [];
    const total = warmup + points * rounds;
    for (let run = 0; run < total; run++) {
      await pause();
      if (ctx.env.now() >= stopAt) break;
      gl.uniform1i(target, run % points);
      const start = ctx.env.now();
      gl.drawArrays(gl.POINTS, 0, points);
      // A pixel read waits until the draw has finished on the GPU.
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      const elapsed = ctx.env.now() - start;
      if (run >= warmup) samples.push(elapsed);
    }
    return { samples };
  } finally {
    contexts.release(gl);
  }
}

// GPUBufferUsage and GPUMapMode flags (WebGPU spec), as literals so no global namespace is needed.
const MAP_READ = 0x0001;
const COPY_SRC = 0x0004;
const COPY_DST = 0x0008;
const STORAGE = 0x0080;
const MAP_MODE_READ = 0x0001;

async function atomicIncrement(ctx: CollectContext, stopAt: number): Promise<Trace> {
  const gpu = readProp(readProp(ctx.env.global, 'navigator'), 'gpu') as GPU | undefined;
  if (typeof readProp(gpu, 'requestAdapter') !== 'function') {
    throw Object.assign(new Error('navigator.gpu is not available'), { name: 'NotSupportedError' });
  }
  const left = () => Math.max(0, stopAt - ctx.env.now());
  const adapter = await within((gpu as GPU).requestAdapter(), left(), null, ctx.signal);
  if (!adapter) throw Object.assign(new Error('no WebGPU adapter'), { name: 'NotSupportedError' });
  stopIfAborted(ctx.signal);
  const device = await adapter.requestDevice();
  devices.add(device);
  try {
    const { workgroups, rounds, warmup } = GPU_TIMING_PARAMS.atomic;
    const bytes = workgroups * 4;
    const counter = device.createBuffer({ size: 4, usage: STORAGE | COPY_DST });
    const order = device.createBuffer({ size: bytes, usage: STORAGE | COPY_SRC });
    const readback = device.createBuffer({ size: bytes, usage: MAP_READ | COPY_DST });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: ATOMIC_SHADER }), entryPoint: 'main' },
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: counter } },
        { binding: 1, resource: { buffer: order } },
      ],
    });
    const zero = new Uint32Array(1);
    const samples: number[] = [];
    const orders: number[] = [];
    for (let run = 0; run < warmup + rounds; run++) {
      stopIfAborted(ctx.signal);
      if (ctx.env.now() >= stopAt) break;
      device.queue.writeBuffer(counter, 0, zero);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(workgroups);
      pass.end();
      encoder.copyBufferToBuffer(order, 0, readback, 0, bytes);
      const start = ctx.env.now();
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(MAP_MODE_READ);
      const elapsed = ctx.env.now() - start;
      const tickets = Array.from(new Uint32Array(readback.getMappedRange().slice(0)));
      readback.unmap();
      if (run >= warmup) {
        samples.push(elapsed);
        orders.push(...tickets);
      }
    }
    return { samples, orders };
  } finally {
    // Destroying the device frees every buffer and pipeline it owns (plan §7.5).
    devices.delete(device);
    device.destroy();
  }
}

const METHODS: Record<GpuTimingMethod, (ctx: CollectContext, stopAt: number) => Promise<Trace>> = {
  'drawnapart-webgl2': drawnApart,
  'atomic-increment-webgpu': atomicIncrement,
};

async function batteryCharging(ctx: CollectContext): Promise<boolean | null> {
  const navigator = readProp(ctx.env.global, 'navigator');
  const getBattery = readProp(navigator, 'getBattery');
  if (typeof getBattery !== 'function') return null;
  try {
    const battery = await within(
      Promise.resolve((getBattery as () => unknown).call(navigator)),
      300,
      null,
      ctx.signal,
    );
    const charging = readProp(battery, 'charging');
    return typeof charging === 'boolean' ? charging : null;
  } catch {
    return null;
  }
}

export const gpuTimingCollector: ParamCollector<GpuTimingRaw> = {
  id: 'render.gpu-timing',
  version: 1,
  tier: 'T4',
  stability: 'S',
  cost: 'heavy',
  contexts: ['window'],
  timeoutMs: 10_000,
  params: GPU_TIMING_PARAMS,
  supports: (env) =>
    globalFunction(env.global, 'WebGL2RenderingContext') !== null ||
    typeof readProp(readProp(env.global, 'navigator'), 'gpu') === 'object',
  async collect(ctx) {
    const started = ctx.env.now();
    // Leave the end of the time limit for the blobs and the release of the contexts.
    const stopAt = Math.min(started + GPU_TIMING_PARAMS.maxDurationMs, ctx.deadline - 1000);
    const traces: GpuTimingTrace[] = [];
    for (const method of GPU_TIMING_PARAMS.methods) {
      stopIfAborted(ctx.signal);
      const timerResolutionMs = timerResolution(ctx.env.now);
      let trace: Trace = { samples: [] };
      let error: SignalError | null = null;
      try {
        trace = await METHODS[method](ctx, stopAt);
      } catch (thrown) {
        if (ctx.signal.aborted) throw thrown;
        error = errorOf(thrown);
      }
      const samplesSha256 =
        trace.samples.length > 0
          ? (await emitBlob(ctx, MEDIA_TYPE.f32le, float32LE(new Float32Array(trace.samples))))
              .sha256
          : null;
      const ordersSha256 =
        trace.orders && trace.orders.length > 0
          ? (await emitBlob(ctx, MEDIA_TYPE.f32le, float32LE(new Float32Array(trace.orders))))
              .sha256
          : null;
      traces.push({
        method,
        error,
        iterations: trace.samples.length,
        timer: 'performance.now',
        timerResolutionMs,
        samplesSha256,
        ordersSha256,
      });
    }
    return {
      traces,
      crossOriginIsolated: ctx.env.crossOriginIsolated,
      charging: await batteryCharging(ctx),
      durationMs: ctx.env.now() - started,
    };
  },
  async cleanup() {
    contexts.releaseAll();
    for (const device of [...devices]) {
      devices.delete(device);
      try {
        device.destroy();
      } catch {
        // Already destroyed.
      }
    }
  },
};
