import { attempt, encodeJs, type JsValue } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/** FingerprintJS's stand-in for a missing Math function. */
const fb = (_x?: number): number => 0;

/** ThumbmarkJS's midpoint-rule integral. */
function integrate(f: (x: number) => number, a: number, b: number, n: number): number {
  const h = (b - a) / n;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = a + (i + 0.5) * h;
    sum += f(x);
  }
  return sum * h;
}

type Expression = readonly [
  id: string,
  js: string,
  evaluate: (M: Math, F: Partial<Math>) => number,
];

/**
 * The expressions W9 adapters read (W9 contract §2): the 24 values of FingerprintJS 5.3.0
 * `getMathFingerprint`, its polyfills included (`F` holds the functions FingerprintJS calls
 * through `M.x || fb`, which may be absent), and the 8 values of ThumbmarkJS 1.13.0 `getMath`,
 * its integrals included. Each is evaluated exactly as written: operation order changes the last
 * bit. `0.12312423423423424` is the shortest spelling of FingerprintJS's `0.123124234234234242`
 * (the same double).
 */
const EXPRESSIONS: readonly Expression[] = [
  [
    'fpjs.acos',
    '(M.acos || fb)(0.123124234234234242)',
    (_, F) => (F.acos || fb)(0.12312423423423424),
  ],
  ['fpjs.acosh', '(M.acosh || fb)(1e308)', (_, F) => (F.acosh || fb)(1e308)],
  [
    'fpjs.acoshPf',
    'M.log(1e154 + M.sqrt(1e154 * 1e154 - 1))',
    (M) => M.log(1e154 + M.sqrt(1e154 * 1e154 - 1)),
  ],
  [
    'fpjs.asin',
    '(M.asin || fb)(0.123124234234234242)',
    (_, F) => (F.asin || fb)(0.12312423423423424),
  ],
  ['fpjs.asinh', '(M.asinh || fb)(1)', (_, F) => (F.asinh || fb)(1)],
  ['fpjs.asinhPf', 'M.log(1 + M.sqrt(1 * 1 + 1))', (M) => M.log(1 + M.sqrt(1 * 1 + 1))],
  ['fpjs.atanh', '(M.atanh || fb)(0.5)', (_, F) => (F.atanh || fb)(0.5)],
  ['fpjs.atanhPf', 'M.log((1 + 0.5) / (1 - 0.5)) / 2', (M) => M.log((1 + 0.5) / (1 - 0.5)) / 2],
  ['fpjs.atan', '(M.atan || fb)(0.5)', (_, F) => (F.atan || fb)(0.5)],
  ['fpjs.sin', '(M.sin || fb)(-1e300)', (_, F) => (F.sin || fb)(-1e300)],
  ['fpjs.sinh', '(M.sinh || fb)(1)', (_, F) => (F.sinh || fb)(1)],
  ['fpjs.sinhPf', 'M.exp(1) - 1 / M.exp(1) / 2', (M) => M.exp(1) - 1 / M.exp(1) / 2],
  ['fpjs.cos', '(M.cos || fb)(10.000000000123)', (_, F) => (F.cos || fb)(10.000000000123)],
  ['fpjs.cosh', '(M.cosh || fb)(1)', (_, F) => (F.cosh || fb)(1)],
  ['fpjs.coshPf', '(M.exp(1) + 1 / M.exp(1)) / 2', (M) => (M.exp(1) + 1 / M.exp(1)) / 2],
  ['fpjs.tan', '(M.tan || fb)(-1e300)', (_, F) => (F.tan || fb)(-1e300)],
  ['fpjs.tanh', '(M.tanh || fb)(1)', (_, F) => (F.tanh || fb)(1)],
  [
    'fpjs.tanhPf',
    '(M.exp(2 * 1) - 1) / (M.exp(2 * 1) + 1)',
    (M) => (M.exp(2 * 1) - 1) / (M.exp(2 * 1) + 1),
  ],
  ['fpjs.exp', '(M.exp || fb)(1)', (_, F) => (F.exp || fb)(1)],
  ['fpjs.expm1', '(M.expm1 || fb)(1)', (_, F) => (F.expm1 || fb)(1)],
  ['fpjs.expm1Pf', 'M.exp(1) - 1', (M) => M.exp(1) - 1],
  ['fpjs.log1p', '(M.log1p || fb)(10)', (_, F) => (F.log1p || fb)(10)],
  ['fpjs.log1pPf', 'M.log(1 + 10)', (M) => M.log(1 + 10)],
  ['fpjs.powPI', 'M.pow(M.PI, -100)', (M) => M.pow(M.PI, -100)],
  ['thumbmark.acos', 'M.acos(0.5)', (M) => M.acos(0.5)],
  ['thumbmark.asin', 'integrate(M.asin, -1, 1, 97)', (M) => integrate(M.asin, -1, 1, 97)],
  ['thumbmark.cos', 'integrate(M.cos, 0, M.PI, 97)', (M) => integrate(M.cos, 0, M.PI, 97)],
  ['thumbmark.largeCos', 'M.cos(1e20)', (M) => M.cos(1e20)],
  ['thumbmark.largeSin', 'M.sin(1e20)', (M) => M.sin(1e20)],
  ['thumbmark.largeTan', 'M.tan(1e20)', (M) => M.tan(1e20)],
  ['thumbmark.sin', 'integrate(M.sin, -M.PI, M.PI, 97)', (M) => integrate(M.sin, -M.PI, M.PI, 97)],
  ['thumbmark.tan', 'integrate(M.tan, 0, 2 * M.PI, 97)', (M) => integrate(M.tan, 0, 2 * M.PI, 97)],
];

/** Raw Math results (registry: engine.math, catalog J1). */
export interface MathRaw {
  /**
   * Expression id from params.expressions → its result as jsvalue (NaN, ±Infinity and -0 tagged);
   * `null` when the expression threw.
   */
  readonly results: Record<string, JsValue>;
  /**
   * Byte 3 of a Float32Array holding `Infinity - Infinity`: the sign of the CPU's default NaN,
   * 255 on x86 (negative quiet NaN), 127 on ARM.
   */
  readonly nanSignByte: number | null;
  /** Byte 7 of the same NaN stored as Float64. */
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
  params: {
    helpers: {
      M: 'Math',
      fb: '() => 0',
      integrate:
        '(f, a, b, n) => { const h = (b - a) / n; let sum = 0; for (let i = 0; i < n; i++) { const x = a + (i + 0.5) * h; sum += f(x); } return sum * h; }',
    },
    expressions: Object.fromEntries(EXPRESSIONS.map(([id, js]) => [id, js])),
  },
  async collect({ env }) {
    const math = (readProp(env.global, 'Math') as Math | undefined) ?? Math;
    const results: Record<string, JsValue> = {};
    for (const [id, , evaluate] of EXPRESSIONS) {
      const result = attempt(() => evaluate(math, math));
      results[id] = result.ok ? encodeJs(result.value) : null;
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
