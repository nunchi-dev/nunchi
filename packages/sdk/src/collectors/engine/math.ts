import { attempt, type RawNumber, rawNumber } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/**
 * Math calls with inputs that expose the engine's libm and the CPU (FingerprintJS and FP Pro use
 * similar sets). Each entry: [label, function name, arguments].
 */
const CALLS: ReadonlyArray<readonly [string, string, readonly number[]]> = [
  ['acos(0.123124234234234242)', 'acos', [0.12312423423423424]],
  ['acosh(1e308)', 'acosh', [1e308]],
  ['asin(0.123124234234234242)', 'asin', [0.12312423423423424]],
  ['asinh(1)', 'asinh', [1]],
  ['atan(0.5)', 'atan', [0.5]],
  ['atanh(0.5)', 'atanh', [0.5]],
  ['atan2(0.04, -0.5)', 'atan2', [0.04, -0.5]],
  ['cbrt(100)', 'cbrt', [100]],
  ['cos(10.000000000123)', 'cos', [10.000000000123]],
  ['cosh(1)', 'cosh', [1]],
  ['exp(1)', 'exp', [1]],
  ['expm1(1)', 'expm1', [1]],
  ['log(10)', 'log', [10]],
  ['log1p(10)', 'log1p', [10]],
  ['log2(10)', 'log2', [10]],
  ['log10(7)', 'log10', [7]],
  ['pow(PI, -100)', 'pow', [Math.PI, -100]],
  ['sin(-1e300)', 'sin', [-1e300]],
  ['sinh(1)', 'sinh', [1]],
  ['sqrt(2)', 'sqrt', [2]],
  ['tan(-1e300)', 'tan', [-1e300]],
  ['tanh(1)', 'tanh', [1]],
  ['hypot(3e-200, 4e-200)', 'hypot', [3e-200, 4e-200]],
  ['fround(5.5e-40)', 'fround', [5.5e-40]],
  ['sin(1e16)', 'sin', [1e16]],
  ['exp(-745.1)', 'exp', [-745.1]],
];

/** Raw Math results (registry: engine.math, catalog J1). Non-finite results are strings. */
export interface MathRaw {
  readonly results: Record<string, RawNumber | null>;
  /**
   * Most significant byte of the NaN produced by `Infinity - Infinity`, stored as Float32
   * (`nanSignByte`) and Float64: x86 produces a negative quiet NaN (255), ARM a positive one (127).
   */
  readonly nanSignByte: number | null;
  readonly nanSignByteFloat64: number | null;
}

export const mathCollector: Collector<MathRaw> = {
  id: 'engine.math',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 250,
  phase: 't0',
  params: { calls: CALLS.map(([label]) => label) },
  async collect({ env }) {
    const math = (readProp(env.global, 'Math') as Math | undefined) ?? Math;
    const results: Record<string, RawNumber | null> = {};
    for (const [label, name, args] of CALLS) {
      const result = attempt(() => (readProp(math, name) as (...a: number[]) => number)(...args));
      results[label] =
        result.ok && typeof result.value === 'number' ? rawNumber(result.value) : null;
    }
    // Subtract at run time through typed arrays so that no constant folding hides the CPU's NaN.
    const f32 = new Float32Array(1);
    f32[0] = Number.POSITIVE_INFINITY;
    f32[0] = (f32[0] as number) - (f32[0] as number);
    const f64 = new Float64Array(1);
    f64[0] = Number.POSITIVE_INFINITY;
    f64[0] = (f64[0] as number) - (f64[0] as number);
    return {
      results,
      nanSignByte: new Uint8Array(f32.buffer)[3] ?? null,
      nanSignByteFloat64: new Uint8Array(f64.buffer)[7] ?? null,
    };
  },
};
