import { attempt } from '../../core/probe.js';
import { asNumber, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

/** Compiled at run time on purpose: the SyntaxError message is the signal. */
const UNBALANCED_PATTERN = ['('].join('');

/** Snippets that throw; their error names and messages differ by engine and version. */
const PROBES: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null-property', () => (null as unknown as { x: number }).x],
  ['undefined-call', () => (undefined as unknown as () => void)()],
  ['not-a-function', () => (({}) as unknown as () => void)()],
  ['array-length', () => new Array(-1)],
  ['string-repeat', () => 'a'.repeat(-1)],
  ['json-parse', () => JSON.parse('{')],
  ['bigint-fraction', () => BigInt(1.5)],
  ['symbol-to-string', () => `${Symbol('x') as unknown as string}`],
  ['uri-decode', () => decodeURIComponent('%')],
  ['define-on-primitive', () => Object.defineProperty(1, 'x', {})],
  [
    'frozen-assign', // modules are strict: assigning to a frozen property throws
    () => {
      const frozen = Object.freeze({ a: 1 }) as { a: number };
      frozen.a = 2;
    },
  ],
  ['in-primitive', () => 'x' in (1 as unknown as object)],
  ['new-arrow', () => new ((() => undefined) as unknown as new () => unknown)()],
  ['to-fixed-range', () => (1).toFixed(101)],
  ['invalid-date', () => new Date(Number.NaN).toISOString()],
  ['regexp-syntax', () => new RegExp(UNBALANCED_PATTERN)],
];

export interface ProbeError {
  readonly probe: string;
  readonly error: SignalError | null;
}

/** Raw error and stack characteristics (registry: engine.errors, catalog J2). */
export interface ErrorsRaw {
  readonly errors: ProbeError[];
  /** First lines of an Error stack thrown in a named function (format, not the full trace). */
  readonly stackHead: string[] | null;
  readonly captureStackTrace: boolean;
  readonly stackTraceLimit: number | null;
  /**
   * What the engine threw when a function recursed until the stack overflowed. The depth it
   * reached varies between runs and call sites, so engine.microbench records that.
   */
  readonly recursionError: SignalError | null;
  /** `Function.prototype.toString` of a native function (whitespace differs by engine). */
  readonly nativeFunctionString: string | null;
  /** `eval.toString().length` (33 in V8, 37 in SpiderMonkey). */
  readonly evalToStringLength: number | null;
  /** Own properties of a fresh Error (SpiderMonkey adds fileName, lineNumber, columnNumber). */
  readonly errorOwnProperties: string[] | null;
}

const STACK_LINES = 3;
/** Calls after which the recursion probe stops, for an engine that never overflows. */
export const MAX_STACK_DEPTH = 200_000;

function nunchiStackProbe(): string | undefined {
  return new Error('probe').stack;
}

/**
 * Recurses until the engine throws: the depth reached (`null` when nothing was thrown within
 * MAX_STACK_DEPTH calls) and what was thrown. What is thrown is the same on every run; the depth
 * depends on the stack already in use at the call site and on JIT state.
 */
export function overflowStack(): { depth: number | null; error: SignalError | null } {
  let depth = 0;
  const dive = (): number => {
    depth += 1;
    if (depth > MAX_STACK_DEPTH) return depth;
    // Not a tail call: JavaScriptCore eliminates those in strict code, so it would never overflow.
    return dive() + 1;
  };
  const result = attempt(dive);
  return result.ok ? { depth: null, error: null } : { depth, error: result.error };
}

export const errorsCollector: Collector<ErrorsRaw> = {
  id: 'engine.errors',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 1000,
  params: { probes: PROBES.map(([name]) => name), stackLines: STACK_LINES },
  async collect({ env }) {
    const errors = PROBES.map(([probe, run]): ProbeError => {
      const result = attempt(run);
      return { probe, error: result.ok ? null : result.error };
    });
    const stack = attempt(nunchiStackProbe);
    const ErrorCtor = readProp(env.global, 'Error');
    const overflow = overflowStack();
    const evalFn = readProp(env.global, 'eval');
    const native = attempt(() => Function.prototype.toString.call(Math.max));
    const own = attempt(() => Object.getOwnPropertyNames(new Error('x')));
    return {
      errors,
      stackHead:
        stack.ok && typeof stack.value === 'string'
          ? stack.value.split('\n').slice(0, STACK_LINES)
          : null,
      captureStackTrace: typeof readProp(ErrorCtor, 'captureStackTrace') === 'function',
      stackTraceLimit: asNumber(readProp(ErrorCtor, 'stackTraceLimit')),
      recursionError: overflow.error,
      nativeFunctionString: native.ok ? native.value : null,
      evalToStringLength:
        typeof evalFn === 'function' ? Function.prototype.toString.call(evalFn).length : null,
      errorOwnProperties: own.ok ? own.value : null,
    };
  },
};
