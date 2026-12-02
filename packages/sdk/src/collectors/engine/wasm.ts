import { attempt, type JsValue, jsNumber } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import { isTierAllowed } from '../../core/tier.js';
import type { Collector, SignalError } from '../../core/types.js';

// Tiny WebAssembly modules, built from the binary format, each valid only with one feature.

const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const I32 = 0x7f;
const F32 = 0x7d;
const V128 = 0x7b;

function leb(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  do {
    const byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
    out.push(rest > 0 ? byte | 0x80 : byte);
  } while (rest > 0);
  return out;
}

const vec = (items: number[][]): number[] => [...leb(items.length), ...items.flat()];
const section = (id: number, payload: number[]): number[] => [
  id,
  ...leb(payload.length),
  ...payload,
];
const funcType = (params: number[], results: number[]): number[] => [
  0x60,
  ...vec(params.map((p) => [p])),
  ...vec(results.map((r) => [r])),
];
const body = (code: number[]): number[] => {
  const content = [0x00, ...code, 0x0b]; // no locals, code, end
  return [...leb(content.length), ...content];
};
const f32x4 = (bits: number): number[] => {
  const lane = [bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff];
  return [...lane, ...lane, ...lane, ...lane];
};
const v128Const = (bytes: number[]): number[] => [0xfd, 0x0c, ...bytes];

interface ModuleParts {
  readonly types?: number[][];
  readonly funcs?: number[];
  readonly memory?: number[][];
  readonly tags?: number[][];
  readonly globals?: number[][];
  readonly exports?: ReadonlyArray<readonly [string, number]>;
  readonly bodies?: number[][];
}

function module(parts: ModuleParts): Uint8Array {
  const bytes = [...HEADER];
  if (parts.types) bytes.push(...section(1, vec(parts.types)));
  if (parts.funcs) bytes.push(...section(3, vec(parts.funcs.map((t) => [t]))));
  if (parts.memory) bytes.push(...section(5, vec(parts.memory)));
  if (parts.tags) bytes.push(...section(13, vec(parts.tags)));
  if (parts.globals) bytes.push(...section(6, vec(parts.globals)));
  if (parts.exports) {
    const entries = parts.exports.map(([name, index]) => [
      ...leb(name.length),
      ...[...name].map((c) => c.charCodeAt(0)),
      0x00,
      ...leb(index),
    ]);
    bytes.push(...section(7, vec(entries)));
  }
  if (parts.bodies) bytes.push(...section(10, vec(parts.bodies.map(body))));
  return new Uint8Array(bytes);
}

/** One function of the given type with the given code. */
const fn = (params: number[], results: number[], code: number[], extra: ModuleParts = {}) =>
  module({ types: [funcType(params, results)], funcs: [0], bodies: [code], ...extra });

const ZERO_V128 = new Array<number>(16).fill(0);

/** Feature → module that validates only with the feature (params: the feature names). */
const FEATURES: ReadonlyArray<readonly [string, Uint8Array]> = [
  ['simd', fn([], [V128], v128Const(ZERO_V128))],
  [
    'relaxed-simd',
    fn([], [V128], [...v128Const(ZERO_V128), ...v128Const(ZERO_V128), 0xfd, 0x80, 0x02]),
  ],
  ['threads', module({ memory: [[0x03, 0x01, 0x01]] })],
  ['exceptions', fn([], [], [0x06, 0x40, 0x07, 0x00, 0x0b], { tags: [[0x00, 0x00]] })],
  ['exnref', fn([], [], [0x1f, 0x40, 0x00, 0x0b])],
  ['tail-call', fn([], [], [0x12, 0x00])],
  ['gc', module({ types: [[0x5f, 0x00]] })],
  ['memory64', module({ memory: [[0x04, 0x01]] })],
  [
    'multi-memory',
    module({
      memory: [
        [0x00, 0x01],
        [0x00, 0x01],
      ],
    }),
  ],
  ['reference-types', fn([], [], [0xd0, 0x6f, 0x1a])],
  [
    'bulk-memory',
    fn([], [], [0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0xfc, 0x0b, 0x00], {
      memory: [[0x00, 0x01]],
    }),
  ],
  ['multi-value', fn([], [I32, I32], [0x41, 0x00, 0x41, 0x00])],
  ['sign-extension', fn([], [], [0x41, 0x00, 0xc0, 0x1a])],
  ['saturating-conversion', fn([], [], [0x43, 0, 0, 0, 0, 0xfc, 0x00, 0x1a])],
  ['extended-const', module({ globals: [[I32, 0x00, 0x41, 0x01, 0x41, 0x02, 0x6a, 0x0b]] })],
];

/** API objects whose presence marks a feature (JSPI, type reflection, exception handling). */
const API_FEATURES = ['Suspending', 'promising', 'Function', 'Tag', 'Exception', 'JSTag'] as const;

// Relaxed SIMD results differ between x86 and ARM: FMA use in relaxed_madd, out-of-range
// truncation and out-of-range swizzle indices. f32 inputs as bit patterns.
const A_BITS = 0x3f800800; // 1 + 2^-12; a*a = 1 + 2^-11 + 2^-24
const C_BITS = 0xbf801000; // -(1 + 2^-11): the sum is 0 without FMA, 2^-24 with FMA
const NAN_BITS = 0x7fc00000;
const BIG_BITS = 0x4f32d05e; // 3e9, above i32 range
const RELAXED = module({
  types: [funcType([], [F32]), funcType([], [I32])],
  funcs: [0, 1, 1, 1],
  exports: [
    ['madd', 0],
    ['truncNaN', 1],
    ['truncBig', 2],
    ['swizzle', 3],
  ],
  bodies: [
    [
      ...v128Const(f32x4(A_BITS)),
      ...v128Const(f32x4(A_BITS)),
      ...v128Const(f32x4(C_BITS)),
      ...[0xfd, 0x85, 0x02], // f32x4.relaxed_madd
      ...[0xfd, 0x1f, 0x00], // f32x4.extract_lane 0
    ],
    [...v128Const(f32x4(NAN_BITS)), 0xfd, 0x81, 0x02, 0xfd, 0x1b, 0x00],
    [...v128Const(f32x4(BIG_BITS)), 0xfd, 0x81, 0x02, 0xfd, 0x1b, 0x00],
    [
      ...v128Const([...new Array<number>(16).keys()].map((i) => i + 1)),
      ...v128Const(new Array<number>(16).fill(0x11)), // index 17: x86 wraps, ARM yields 0
      ...[0xfd, 0x80, 0x02], // i8x16.relaxed_swizzle
      ...[0xfd, 0x16, 0x00], // i8x16.extract_lane_u 0
    ],
  ],
});

/** Raw WebAssembly support (registry: engine.wasm, catalog J4). */
export interface WasmRaw {
  /** Features from params.features whose probe module validates. */
  readonly features: string[];
  /** `WebAssembly.*` API members present from params.apis. */
  readonly apis: string[];
  /**
   * Whether the relaxed-SIMD module was compiled and run: only in research mode (consent tier
   * T4) and where relaxed-simd validates. `relaxed` and `relaxedError` hold the outcome.
   */
  readonly relaxedRun: boolean;
  /** Relaxed SIMD results; `null` when the module was not run or compilation failed. */
  readonly relaxed: {
    /** jsvalue number: 0 without FMA, 2^-24 with FMA. */
    readonly madd: JsValue;
    readonly truncNaN: number;
    readonly truncBig: number;
    readonly swizzle: number;
  } | null;
  readonly relaxedError: SignalError | null;
}

export const wasmCollector: Collector<WasmRaw> = {
  id: 'engine.wasm',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 1000,
  params: { features: FEATURES.map(([name]) => name), apis: [...API_FEATURES] },
  supports: (env) =>
    typeof readProp(readProp(env.global, 'WebAssembly'), 'validate') === 'function',
  async collect({ env, consentTier }) {
    const wasm = readProp(env.global, 'WebAssembly') as typeof WebAssembly;
    const features = FEATURES.filter(([, bytes]) => {
      const result = attempt(() => wasm.validate(bytes as BufferSource));
      return result.ok && result.value;
    }).map(([name]) => name);
    const apis = API_FEATURES.filter((name) => readProp(wasm, name) !== undefined);
    // Validating is not subject to CSP, compiling is ('wasm-unsafe-eval'). A page cannot ask
    // whether compiling is allowed, and a blocked compile still fires securitypolicyviolation and
    // reports to the site even when the error is caught, so only research mode compiles.
    const relaxedRun = features.includes('relaxed-simd') && isTierAllowed('T4', consentTier);
    let relaxed: WasmRaw['relaxed'] = null;
    let relaxedError: SignalError | null = null;
    if (relaxedRun) {
      const run = attempt(() => {
        const instance = new wasm.Instance(new wasm.Module(RELAXED as BufferSource));
        const exports = instance.exports as Record<string, () => number>;
        return {
          madd: jsNumber((exports.madd as () => number)()),
          truncNaN: (exports.truncNaN as () => number)(),
          truncBig: (exports.truncBig as () => number)(),
          swizzle: (exports.swizzle as () => number)(),
        };
      });
      if (run.ok) relaxed = run.value;
      else relaxedError = run.error;
    }
    return { features, apis, relaxedRun, relaxed, relaxedError };
  },
};
