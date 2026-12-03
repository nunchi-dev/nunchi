import { readProp } from '../../core/read.js';
import type { SignalError } from '../../core/types.js';
import { encodeJs, type JsValue } from '../_shared/jsvalue.js';
import {
  EVENT_LOOP_TIMEOUT_MS,
  errorOf,
  type ParamCollector,
  yieldOrAbort,
} from '../_shared/util.js';
import { createCanvas } from './canvasSurface.js';
import { type FpjsEngine, fpjsEngine } from './fpjs.js';
import { type GL, GlContexts, webglSupported } from './webglContext.js';

/**
 * render.webgl-params (catalog R6). The main record follows FingerprintJS 5.3.0 `getWebGlBasics`
 * and `getWebGlExtensions` (MIT, Copyright (c) 2025 FingerprintJS, Inc) on one WebGL 1 context, in
 * their order and in the shape W9's adapters read (docs/proposals/W9-contract.md §2); W2 adds a
 * WebGL 2 context's limits and the major-performance-caveat test.
 */

/** FingerprintJS 5.3.0 `validContextParameters`: the 80 codes whose `getParameter` value it records. */
export const FPJS_PARAMETER_CODES: readonly number[] = [
  10752, 2849, 2884, 2885, 2886, 2928, 2929, 2930, 2931, 2932, 2960, 2961, 2962, 2963, 2964, 2965,
  2966, 2967, 2968, 2978, 3024, 3042, 3088, 3089, 3106, 3107, 32773, 32777, 32823, 32824, 32936,
  32937, 32938, 32939, 32968, 32969, 32970, 32971, 3317, 33170, 3333, 3379, 3386, 33901, 33902,
  34016, 34024, 34076, 3408, 3410, 3411, 3412, 3413, 3414, 3415, 34467, 34816, 34817, 34818, 34819,
  34877, 34921, 34930, 35660, 35661, 35724, 35738, 35739, 36003, 36004, 36005, 36347, 36348, 36349,
  37440, 37441, 37443, 7936, 7937, 7938,
];

/** FingerprintJS 5.3.0 `validExtensionParams`: read right after enabling the owning extension. */
export const FPJS_EXTENSION_PARAMETER_CODES: readonly number[] = [
  34047, 35723, 36063, 34852, 34853, 34854, 34229, 36392, 36795, 38449,
];
/** Limits that exist only in WebGL 2 contexts, read by name from a separate context. */
export const WEBGL2_PARAMETERS: readonly string[] = [
  'VERSION',
  'SHADING_LANGUAGE_VERSION',
  'MAX_3D_TEXTURE_SIZE',
  'MAX_ARRAY_TEXTURE_LAYERS',
  'MAX_CLIENT_WAIT_TIMEOUT_WEBGL',
  'MAX_COLOR_ATTACHMENTS',
  'MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS',
  'MAX_COMBINED_UNIFORM_BLOCKS',
  'MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS',
  'MAX_DRAW_BUFFERS',
  'MAX_ELEMENT_INDEX',
  'MAX_ELEMENTS_INDICES',
  'MAX_ELEMENTS_VERTICES',
  'MAX_FRAGMENT_INPUT_COMPONENTS',
  'MAX_FRAGMENT_UNIFORM_BLOCKS',
  'MAX_FRAGMENT_UNIFORM_COMPONENTS',
  'MAX_PROGRAM_TEXEL_OFFSET',
  'MAX_SAMPLES',
  'MAX_SERVER_WAIT_TIMEOUT',
  'MAX_TEXTURE_LOD_BIAS',
  'MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS',
  'MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS',
  'MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS',
  'MAX_UNIFORM_BLOCK_SIZE',
  'MAX_UNIFORM_BUFFER_BINDINGS',
  'MAX_VARYING_COMPONENTS',
  'MAX_VERTEX_OUTPUT_COMPONENTS',
  'MAX_VERTEX_UNIFORM_BLOCKS',
  'MAX_VERTEX_UNIFORM_COMPONENTS',
  'MIN_PROGRAM_TEXEL_OFFSET',
  'UNIFORM_BUFFER_OFFSET_ALIGNMENT',
];

const SHADER_TYPES = ['FRAGMENT_SHADER', 'VERTEX_SHADER'] as const;
const PRECISION_TYPES = [
  'LOW_FLOAT',
  'MEDIUM_FLOAT',
  'HIGH_FLOAT',
  'LOW_INT',
  'MEDIUM_INT',
  'HIGH_INT',
] as const;

/** FingerprintJS `getWebGLContext`: the first of these that works, on one default-size canvas. */
const CONTEXT_TYPES = ['webgl', 'experimental-webgl'] as const;
const FPJS_CANVAS = { width: 300, height: 150 } as const;

/** Registry `params` of render.webgl-params. */
export const WEBGL_PARAMS_PARAMS = Object.freeze({
  contextTypes: CONTEXT_TYPES,
  canvas: FPJS_CANVAS,
  parameterCodes: FPJS_PARAMETER_CODES,
  extensionParameterCodes: FPJS_EXTENSION_PARAMETER_CODES,
  shaderTypes: SHADER_TYPES,
  precisionTypes: PRECISION_TYPES,
  webgl2Parameters: WEBGL2_PARAMETERS,
});

/** `[name, code]`, or `[name, code, getParameter(code)]` for the extension parameter codes. */
export type ExtensionConstant =
  | readonly [name: string, code: number]
  | readonly [name: string, code: number, value: JsValue];

/** The FingerprintJS part of the record; members after `contextType` exist once a context does. */
export interface FpjsWebglRaw {
  readonly contextType: (typeof CONTEXT_TYPES)[number] | null;
  readonly getParameterIsFunction?: boolean;
  /** `skipped` on Gecko, where FingerprintJS does not request the extension (it warns there). */
  readonly debugRendererInfo?: 'available' | 'unavailable' | 'skipped';
  readonly version?: JsValue;
  readonly vendor?: JsValue;
  readonly renderer?: JsValue;
  readonly shadingLanguageVersion?: JsValue;
  /** Through `WEBGL_debug_renderer_info`; `null` when it is unavailable or skipped. */
  readonly unmaskedVendor?: JsValue;
  readonly unmaskedRenderer?: JsValue;
  /** `getContextAttributes()` in key order. */
  readonly contextAttributes?: ReadonlyArray<readonly [string, JsValue]> | null;
  /** Constant-like keys of the context prototype with their codes, in enumeration order. */
  readonly constants?: ReadonlyArray<readonly [string, number]>;
  /** `getParameter(code)` for each `params.parameterCodes` code found among the constants. */
  readonly parameters?: Readonly<Record<string, JsValue>>;
  /** `getSupportedExtensions()` in reported order (Brave farbles this list). */
  readonly extensions?: readonly string[] | null;
  /**
   * Per extension: its constants, `null` when `getExtension` fails, `skipped` for the extensions
   * FingerprintJS avoids (debug renderer info on Gecko, polygon mode on Chromium and WebKit).
   */
  readonly extensionConstants?: Readonly<
    Record<string, readonly ExtensionConstant[] | null | 'skipped'>
  >;
  /** `[rangeMin, rangeMax, precision]` per `SHADER.PRECISION`. */
  readonly shaderPrecisions?: Readonly<Record<string, readonly [number, number, number] | null>>;
}

/** W2's WebGL 2 context: `params.webgl2Parameters` by name and the extension list. */
export interface Webgl2Raw {
  readonly parameters: Readonly<Record<string, JsValue>>;
  readonly extensions: readonly string[] | null;
}

/** Raw value of render.webgl-params (catalog R6). */
export interface WebglParamsRaw extends FpjsWebglRaw {
  /** A WebGL 1 step threw; the members collected before it stay. */
  readonly error: SignalError | null;
  readonly webgl2: Webgl2Raw | null;
  /**
   * A context with `failIfMajorPerformanceCaveat: true` could not be created although a default
   * one could: software rendering or a blocklisted GPU. `null` when WebGL is unavailable.
   */
  readonly majorPerformanceCaveat: boolean | null;
}

/** FingerprintJS `isConstantLike`. */
const isConstantLike = (key: string): boolean => !/[^A-Z0-9_x]/.test(key);

const constantsOf = (target: object): string[] => {
  const proto = Object.getPrototypeOf(target) as object | null;
  return proto ? Object.keys(proto).filter(isConstantLike) : [];
};

const codeOf = (target: object, name: string): number => {
  const code = readProp(target, name);
  return typeof code === 'number' ? code : Number.NaN;
};

function openFpjsContext(
  global: object,
  contexts: GlContexts,
): { gl: GL | null; contextType: FpjsWebglRaw['contextType'] } {
  const canvas = createCanvas(global, FPJS_CANVAS.width, FPJS_CANVAS.height);
  if (!canvas) return { gl: null, contextType: null };
  for (const type of CONTEXT_TYPES) {
    let gl: GL | null = null;
    try {
      gl = canvas.getContext(type as 'webgl') as GL | null;
    } catch {
      gl = null;
    }
    if (gl) {
      contexts.adopt(gl);
      return { gl, contextType: type };
    }
  }
  return { gl: null, contextType: null };
}

/** FingerprintJS `getWebGlBasics` then `getWebGlExtensions`; every value is read as they read it. */
function fpjsParameters(gl: GL, engine: FpjsEngine, raw: Record<string, unknown>): void {
  raw.getParameterIsFunction = typeof gl.getParameter === 'function';
  if (!raw.getParameterIsFunction) return;
  let debug: WEBGL_debug_renderer_info | null = null;
  if (engine.gecko) raw.debugRendererInfo = 'skipped';
  else {
    debug = gl.getExtension('WEBGL_debug_renderer_info');
    raw.debugRendererInfo = debug ? 'available' : 'unavailable';
  }
  raw.version = encodeJs(gl.getParameter(gl.VERSION));
  raw.vendor = encodeJs(gl.getParameter(gl.VENDOR));
  raw.renderer = encodeJs(gl.getParameter(gl.RENDERER));
  raw.shadingLanguageVersion = encodeJs(gl.getParameter(gl.SHADING_LANGUAGE_VERSION));
  raw.unmaskedVendor = debug ? encodeJs(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : null;
  raw.unmaskedRenderer = debug ? encodeJs(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : null;

  const extensions = gl.getSupportedExtensions();
  const attributes = gl.getContextAttributes();
  raw.contextAttributes = attributes
    ? Object.keys(attributes).map((key) => [
        key,
        encodeJs((attributes as Record<string, unknown>)[key]),
      ])
    : null;
  const constants = constantsOf(gl).map((key) => [key, codeOf(gl, key)] as const);
  raw.constants = constants;
  const valid = new Set(FPJS_PARAMETER_CODES);
  const parameters: Record<string, JsValue> = {};
  raw.parameters = parameters;
  for (const [, code] of constants) {
    if (valid.has(code) && !(String(code) in parameters)) {
      parameters[String(code)] = encodeJs(gl.getParameter(code));
    }
  }
  raw.extensions = extensions ? [...extensions] : null;
  const validExtension = new Set(FPJS_EXTENSION_PARAMETER_CODES);
  const extensionConstants: Record<string, readonly ExtensionConstant[] | null | 'skipped'> = {};
  raw.extensionConstants = extensionConstants;
  for (const name of extensions ?? []) {
    if (
      (name === 'WEBGL_debug_renderer_info' && engine.gecko) ||
      (name === 'WEBGL_polygon_mode' && (engine.chromium || engine.webkit))
    ) {
      extensionConstants[name] = 'skipped';
      continue;
    }
    const extension: unknown = gl.getExtension(name);
    if (typeof extension !== 'object' || extension === null) {
      extensionConstants[name] = null;
      continue;
    }
    extensionConstants[name] = constantsOf(extension).map((key): ExtensionConstant => {
      const code = codeOf(extension, key);
      return validExtension.has(code) ? [key, code, encodeJs(gl.getParameter(code))] : [key, code];
    });
  }
  const shaderPrecisions: Record<string, readonly [number, number, number] | null> = {};
  raw.shaderPrecisions = shaderPrecisions;
  for (const shaderType of SHADER_TYPES) {
    for (const precisionType of PRECISION_TYPES) {
      const format = gl.getShaderPrecisionFormat(codeOf(gl, shaderType), codeOf(gl, precisionType));
      shaderPrecisions[`${shaderType}.${precisionType}`] = format
        ? [format.rangeMin, format.rangeMax, format.precision]
        : null;
    }
  }
}

function webgl2Parameters(global: object, contexts: GlContexts): Webgl2Raw | null {
  const created = contexts.create(global, 'webgl2');
  if (!created) return null;
  const { gl } = created;
  try {
    const parameters: Record<string, JsValue> = {};
    for (const name of WEBGL2_PARAMETERS) {
      const code = codeOf(gl, name);
      if (Number.isNaN(code)) continue;
      parameters[name] = encodeJs(gl.getParameter(code));
    }
    const extensions = gl.getSupportedExtensions();
    return { parameters, extensions: extensions ? [...extensions] : null };
  } finally {
    contexts.release(gl);
  }
}

const contexts = new GlContexts();

export const webglParamsCollector: ParamCollector<WebglParamsRaw> = {
  id: 'render.webgl-params',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  // Three contexts per run, each 0.7–1.5 s in a cold Firefox and more under CPU load, and every
  // task waits behind the other collectors of the run.
  timeoutMs: 2 * EVENT_LOOP_TIMEOUT_MS,
  params: WEBGL_PARAMS_PARAMS,
  supports: webglSupported,
  async collect({ env, signal }) {
    // One context per task: creating a context can take half a second in a cold engine (Firefox
    // without a warm GL setup), and three in the run's first task blocked the page for 1.5 s
    // while every other collector waited.
    await yieldOrAbort(signal);
    const { gl, contextType } = openFpjsContext(env.global, contexts);
    // Without WebGL 1 the other attempts would fail too, each with a console warning in Firefox.
    if (!gl) return { contextType: null, error: null, webgl2: null, majorPerformanceCaveat: null };
    const raw: Record<string, unknown> = { contextType };
    let error: SignalError | null = null;
    try {
      fpjsParameters(gl, fpjsEngine(env.global), raw);
    } catch (thrown) {
      error = errorOf(thrown);
    } finally {
      contexts.release(gl);
    }
    await yieldOrAbort(signal);
    const webgl2 = webgl2Parameters(env.global, contexts);
    await yieldOrAbort(signal);
    const strict = contexts.create(env.global, 'webgl', { failIfMajorPerformanceCaveat: true });
    if (strict) contexts.release(strict.gl);
    return {
      ...(raw as unknown as FpjsWebglRaw),
      error,
      webgl2,
      majorPerformanceCaveat: strict === null,
    };
  },
  async cleanup() {
    contexts.releaseAll();
  },
};
