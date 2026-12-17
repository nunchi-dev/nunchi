import { waitBudget } from '../../core/probe.js';
import { asBoolean, asNumber, asString, readProp } from '../../core/read.js';
import type { SignalError } from '../../core/types.js';
import {
  errorOf,
  finiteOrNull,
  type ParamCollector,
  stopIfAborted,
  within,
} from '../_shared/util.js';

/** Spec limits read in this order; limits an engine adds are appended as found (registry `params`). */
export const WEBGPU_LIMITS: readonly string[] = [
  'maxTextureDimension1D',
  'maxTextureDimension2D',
  'maxTextureDimension3D',
  'maxTextureArrayLayers',
  'maxBindGroups',
  'maxBindGroupsPlusVertexBuffers',
  'maxBindingsPerBindGroup',
  'maxDynamicUniformBuffersPerPipelineLayout',
  'maxDynamicStorageBuffersPerPipelineLayout',
  'maxSampledTexturesPerShaderStage',
  'maxSamplersPerShaderStage',
  'maxStorageBuffersPerShaderStage',
  'maxStorageTexturesPerShaderStage',
  'maxUniformBuffersPerShaderStage',
  'maxUniformBufferBindingSize',
  'maxStorageBufferBindingSize',
  'minUniformBufferOffsetAlignment',
  'minStorageBufferOffsetAlignment',
  'maxVertexBuffers',
  'maxBufferSize',
  'maxVertexAttributes',
  'maxVertexBufferArrayStride',
  'maxInterStageShaderVariables',
  'maxColorAttachments',
  'maxColorAttachmentBytesPerSample',
  'maxComputeWorkgroupStorageSize',
  'maxComputeInvocationsPerWorkgroup',
  'maxComputeWorkgroupSizeX',
  'maxComputeWorkgroupSizeY',
  'maxComputeWorkgroupSizeZ',
  'maxComputeWorkgroupsPerDimension',
  'maxStorageBuffersInVertexStage',
  'maxStorageBuffersInFragmentStage',
  'maxStorageTexturesInVertexStage',
  'maxStorageTexturesInFragmentStage',
];

/** Upper bound for one `requestAdapter` call (some engines never settle without a GPU process). */
const ADAPTER_TIMEOUT_MS = 800;
/** The collector's time limit; also the upper bound of the compute probe's wait. */
const TIMEOUT_MS = 3000;
/** `within` fallback for a request that did not settle, distinct from a `null` adapter. */
const UNSETTLED = Symbol('unsettled');

const ADAPTER_REQUESTS = [
  { label: 'default', options: undefined },
  { label: 'low-power', options: { powerPreference: 'low-power' } },
  { label: 'high-performance', options: { powerPreference: 'high-performance' } },
] as const;

/**
 * Chromium ignores `powerPreference` on Windows and logs a console warning for every request that
 * sets it (crbug.com/369219127), so the dual-GPU probes run only elsewhere (plan §7.5).
 */
function powerPreferenceIgnored(global: object): boolean {
  const navigator = readProp(global, 'navigator');
  const platform =
    asString(readProp(readProp(navigator, 'userAgentData'), 'platform')) ??
    asString(readProp(navigator, 'platform')) ??
    '';
  return /^win/i.test(platform);
}

/** Inputs of the compute probe; they come from a buffer so the GPU, not the compiler, evaluates. */
export const COMPUTE_INPUTS: readonly number[] = [10000, 10.5, 3, 0.3, 2, 0.7, 1.0000001, 0.1];

const COMPUTE_SHADER = `
@group(0) @binding(0) var<storage, read> input: array<f32>;
@group(0) @binding(1) var<storage, read_write> output: array<f32>;
@compute @workgroup_size(1)
fn main() {
  output[0] = sin(input[0]);
  output[1] = cos(input[0]);
  output[2] = exp(input[1]);
  output[3] = log(input[2]);
  output[4] = pow(input[4], input[3]);
  output[5] = sqrt(input[4]);
  output[6] = inverseSqrt(input[2]);
  output[7] = atan2(input[5], input[2]);
  output[8] = tanh(input[5]);
  output[9] = fma(input[6], input[6], -input[6] * 2.0);
  output[10] = sinh(input[4]);
  output[11] = acos(input[3]);
  output[12] = exp2(input[7]);
  output[13] = log2(input[0]);
  output[14] = fract(input[0] * input[6]);
  output[15] = input[5] / input[2];
}`;
const COMPUTE_OUTPUTS = 16;

// GPUBufferUsage and GPUMapMode flags (WebGPU spec), as literals so no global namespace is needed.
const MAP_READ = 0x0001;
const COPY_SRC = 0x0004;
const COPY_DST = 0x0008;
const STORAGE = 0x0080;
const MAP_MODE_READ = 0x0001;

export interface AdapterInfoRaw {
  readonly vendor: string | null;
  readonly architecture: string | null;
  readonly device: string | null;
  readonly description: string | null;
  readonly subgroupMinSize: number | null;
  readonly subgroupMaxSize: number | null;
}

export interface AdapterRaw {
  readonly request: string;
  /**
   * `null` when `requestAdapter` resolved to `null` (no adapter for these options, `error` null),
   * or with `error.name` `TimeoutError` when the request did not settle within
   * `params.adapterTimeoutMs`, or within the shorter wait the collector's time limit left, or was
   * never sent because no time was left (`error.message` tells these apart; the last says nothing
   * about the GPU).
   */
  readonly info: AdapterInfoRaw | null;
  /** `GPUAdapterInfo.isFallbackAdapter`, or the older `GPUAdapter.isFallbackAdapter`. */
  readonly isFallbackAdapter: boolean | null;
  readonly features: readonly string[] | null;
  readonly limits: Readonly<Record<string, number | null>> | null;
  readonly error: SignalError | null;
}

/** Raw value of render.webgpu (catalog R8). */
export interface WebgpuRaw {
  readonly preferredCanvasFormat: string | null;
  readonly wgslLanguageFeatures: readonly string[] | null;
  /** `low-power` and `high-performance` adapters were requested (not on Windows, see above). */
  readonly powerPreferenceProbed: boolean;
  readonly adapters: readonly AdapterRaw[];
  /** Float32 bit patterns (uint32) of the compute probe outputs on the default adapter. */
  readonly computeBits: readonly number[] | null;
  /**
   * Error of the compute probe as thrown, or `TimeoutError` when it did not finish before the
   * collector's time limit or was not started because no time was left (`message` says which).
   */
  readonly computeError: SignalError | null;
}

const timeoutError = (message: string) =>
  Object.assign(new Error(message), { name: 'TimeoutError' });

const setlike = (value: unknown): string[] | null => {
  if (typeof value !== 'object' || value === null || !(Symbol.iterator in value)) return null;
  return [...(value as Iterable<unknown>)].filter(
    (item): item is string => typeof item === 'string',
  );
};

function limitsOf(limits: unknown): Record<string, number | null> | null {
  if (typeof limits !== 'object' || limits === null) return null;
  const names = [...WEBGPU_LIMITS];
  for (const key in limits) if (!names.includes(key)) names.push(key);
  const out: Record<string, number | null> = {};
  for (const name of names) out[name] = finiteOrNull(readProp(limits, name));
  return out;
}

function infoOf(info: unknown): AdapterInfoRaw | null {
  if (typeof info !== 'object' || info === null) return null;
  return {
    vendor: asString(readProp(info, 'vendor')),
    architecture: asString(readProp(info, 'architecture')),
    device: asString(readProp(info, 'device')),
    description: asString(readProp(info, 'description')),
    subgroupMinSize: asNumber(readProp(info, 'subgroupMinSize')),
    subgroupMaxSize: asNumber(readProp(info, 'subgroupMaxSize')),
  };
}

async function compute(adapter: GPUAdapter, signal: AbortSignal): Promise<number[]> {
  const device = await adapter.requestDevice();
  try {
    if (signal.aborted) throw new Error('aborted');
    const input = device.createBuffer({
      size: COMPUTE_INPUTS.length * 4,
      usage: STORAGE,
      mappedAtCreation: true,
    });
    new Float32Array(input.getMappedRange()).set(COMPUTE_INPUTS);
    input.unmap();
    const output = device.createBuffer({ size: COMPUTE_OUTPUTS * 4, usage: STORAGE | COPY_SRC });
    const readback = device.createBuffer({
      size: COMPUTE_OUTPUTS * 4,
      usage: MAP_READ | COPY_DST,
    });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: COMPUTE_SHADER }), entryPoint: 'main' },
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, COMPUTE_OUTPUTS * 4);
    device.queue.submit([encoder.finish()]);
    if (signal.aborted) throw new Error('aborted');
    await readback.mapAsync(MAP_MODE_READ);
    const bits = Array.from(new Uint32Array(readback.getMappedRange().slice(0)));
    readback.unmap();
    return bits;
  } finally {
    // Destroying the device frees every buffer and pipeline it owns (plan §7.5).
    device.destroy();
  }
}

/**
 * WebGPU adapter evidence. Brave 1.93 empties adapter info and Firefox drops some fields; limits
 * and features usually survive. Every device created for the compute probe is destroyed.
 */
/** Registry `params` of render.webgpu. */
export const WEBGPU_PARAMS = Object.freeze({
  limits: WEBGPU_LIMITS,
  adapterRequests: ADAPTER_REQUESTS,
  adapterTimeoutMs: ADAPTER_TIMEOUT_MS,
  computeInputs: COMPUTE_INPUTS,
  computeShader: COMPUTE_SHADER,
});

export const webgpuCollector: ParamCollector<WebgpuRaw> = {
  id: 'render.webgpu',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window', 'worker'],
  requires: { secureContext: true },
  timeoutMs: TIMEOUT_MS,
  params: WEBGPU_PARAMS,
  supports: (env) =>
    typeof readProp(readProp(readProp(env.global, 'navigator'), 'gpu'), 'requestAdapter') ===
    'function',
  async collect({ env, signal, deadline }) {
    const gpu = readProp(readProp(env.global, 'navigator'), 'gpu') as GPU;
    let preferredCanvasFormat: string | null = null;
    try {
      preferredCanvasFormat = gpu.getPreferredCanvasFormat();
    } catch {
      preferredCanvasFormat = null;
    }
    const powerPreferenceProbed = !powerPreferenceIgnored(env.global);
    const requests = powerPreferenceProbed ? ADAPTER_REQUESTS : ADAPTER_REQUESTS.slice(0, 1);
    const adapters: AdapterRaw[] = [];
    let defaultAdapter: GPUAdapter | null = null;
    for (const request of requests) {
      stopIfAborted(signal);
      try {
        // Each request waits ADAPTER_TIMEOUT_MS at most, and none past the run's deadline: three
        // requests that never settle took 2.4 s of the 3 s limit, and the compute step had none
        // of its own, so the runner could drop the adapters already read (#59).
        const wait = waitBudget(deadline, env.now, ADAPTER_TIMEOUT_MS);
        if (wait === 0) throw timeoutError('no time was left for requestAdapter');
        const adapter = await within(gpu.requestAdapter(request.options), wait, UNSETTLED, signal);
        if (adapter === UNSETTLED) {
          // Not the same as "no adapter": a slow GPU process or a starved main thread looks like
          // a blocklisted GPU otherwise (ADR 0002, the record says what happened).
          throw signal.aborted
            ? Object.assign(new Error('requestAdapter was aborted'), { name: 'AbortError' })
            : timeoutError(
                wait < ADAPTER_TIMEOUT_MS
                  ? "requestAdapter did not settle before the collector's time limit"
                  : `requestAdapter did not settle within ${ADAPTER_TIMEOUT_MS} ms`,
              );
        }
        if (request.label === 'default') defaultAdapter = adapter;
        adapters.push({
          request: request.label,
          info: adapter ? infoOf(readProp(adapter, 'info')) : null,
          isFallbackAdapter: adapter
            ? (asBoolean(readProp(readProp(adapter, 'info'), 'isFallbackAdapter')) ??
              asBoolean(readProp(adapter, 'isFallbackAdapter')))
            : null,
          features: adapter ? setlike(adapter.features) : null,
          limits: adapter ? limitsOf(adapter.limits) : null,
          error: null,
        });
      } catch (error) {
        adapters.push({
          request: request.label,
          info: null,
          isFallbackAdapter: null,
          features: null,
          limits: null,
          error: errorOf(error),
        });
      }
    }
    let computeBits: number[] | null = null;
    let computeError: SignalError | null = null;
    stopIfAborted(signal);
    if (defaultAdapter) {
      try {
        // The device request and the read-back are waits as well. Given up at the deadline, the
        // probe is told to stop: it submits no work and destroys its device as soon as the device
        // request settles. A read-back that never settles still holds its device, as before.
        const wait = waitBudget(deadline, env.now, TIMEOUT_MS);
        if (wait === 0) throw timeoutError('no time was left for the compute probe');
        const probe = new AbortController();
        const stopProbe = () => probe.abort();
        signal.addEventListener('abort', stopProbe, { once: true });
        let bits: number[] | typeof UNSETTLED;
        try {
          bits = await within(compute(defaultAdapter, probe.signal), wait, UNSETTLED, signal);
        } finally {
          signal.removeEventListener('abort', stopProbe);
        }
        if (bits === UNSETTLED) probe.abort();
        stopIfAborted(signal);
        if (bits === UNSETTLED) {
          throw timeoutError("the compute probe did not finish before the collector's time limit");
        }
        computeBits = bits;
      } catch (error) {
        if (signal.aborted) throw error;
        computeError = errorOf(error);
      }
    }
    return {
      preferredCanvasFormat,
      wgslLanguageFeatures: setlike(readProp(gpu, 'wgslLanguageFeatures')),
      powerPreferenceProbed,
      adapters,
      computeBits,
      computeError,
    };
  },
};
