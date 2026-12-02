import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';
import { finiteOrNull } from '../_shared/util.js';
import { avoidedExtensions, type GL, GlContexts, webglSupported } from './webglContext.js';

/**
 * WebGL 1 parameters (registry `params.parameters`): limits and renderer strings plus the default
 * state that FingerprintJS records. They are read before any extension is enabled.
 */
export const WEBGL1_PARAMETERS: readonly string[] = [
  'VERSION',
  'SHADING_LANGUAGE_VERSION',
  'VENDOR',
  'RENDERER',
  'ALIASED_LINE_WIDTH_RANGE',
  'ALIASED_POINT_SIZE_RANGE',
  'ALPHA_BITS',
  'BLUE_BITS',
  'DEPTH_BITS',
  'GREEN_BITS',
  'RED_BITS',
  'STENCIL_BITS',
  'SUBPIXEL_BITS',
  'MAX_COMBINED_TEXTURE_IMAGE_UNITS',
  'MAX_CUBE_MAP_TEXTURE_SIZE',
  'MAX_FRAGMENT_UNIFORM_VECTORS',
  'MAX_RENDERBUFFER_SIZE',
  'MAX_TEXTURE_IMAGE_UNITS',
  'MAX_TEXTURE_SIZE',
  'MAX_VARYING_VECTORS',
  'MAX_VERTEX_ATTRIBS',
  'MAX_VERTEX_TEXTURE_IMAGE_UNITS',
  'MAX_VERTEX_UNIFORM_VECTORS',
  'MAX_VIEWPORT_DIMS',
  'SAMPLES',
  'SAMPLE_BUFFERS',
  'IMPLEMENTATION_COLOR_READ_FORMAT',
  'IMPLEMENTATION_COLOR_READ_TYPE',
  'COMPRESSED_TEXTURE_FORMATS',
  'ACTIVE_TEXTURE',
  'BLEND',
  'BLEND_COLOR',
  'BLEND_DST_ALPHA',
  'BLEND_DST_RGB',
  'BLEND_EQUATION',
  'BLEND_EQUATION_ALPHA',
  'BLEND_SRC_ALPHA',
  'BLEND_SRC_RGB',
  'COLOR_CLEAR_VALUE',
  'COLOR_WRITEMASK',
  'CULL_FACE',
  'CULL_FACE_MODE',
  'DEPTH_CLEAR_VALUE',
  'DEPTH_FUNC',
  'DEPTH_RANGE',
  'DEPTH_TEST',
  'DEPTH_WRITEMASK',
  'DITHER',
  'FRONT_FACE',
  'GENERATE_MIPMAP_HINT',
  'LINE_WIDTH',
  'PACK_ALIGNMENT',
  'POLYGON_OFFSET_FACTOR',
  'POLYGON_OFFSET_FILL',
  'POLYGON_OFFSET_UNITS',
  'SAMPLE_COVERAGE_INVERT',
  'SAMPLE_COVERAGE_VALUE',
  'SCISSOR_BOX',
  'SCISSOR_TEST',
  'STENCIL_BACK_FAIL',
  'STENCIL_BACK_FUNC',
  'STENCIL_BACK_PASS_DEPTH_FAIL',
  'STENCIL_BACK_PASS_DEPTH_PASS',
  'STENCIL_BACK_REF',
  'STENCIL_BACK_VALUE_MASK',
  'STENCIL_BACK_WRITEMASK',
  'STENCIL_CLEAR_VALUE',
  'STENCIL_FAIL',
  'STENCIL_FUNC',
  'STENCIL_PASS_DEPTH_FAIL',
  'STENCIL_PASS_DEPTH_PASS',
  'STENCIL_REF',
  'STENCIL_TEST',
  'STENCIL_VALUE_MASK',
  'STENCIL_WRITEMASK',
  'UNPACK_ALIGNMENT',
  'UNPACK_COLORSPACE_CONVERSION_WEBGL',
  'UNPACK_FLIP_Y_WEBGL',
  'UNPACK_PREMULTIPLY_ALPHA_WEBGL',
  'VIEWPORT',
];

/** Limits that exist only in WebGL 2 contexts. */
export const WEBGL2_PARAMETERS: readonly string[] = [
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

/** Extension parameters read after enabling the owning extension: `[extension, constant]`. */
export const EXTENSION_PARAMETERS: ReadonlyArray<readonly [string, string]> = [
  ['EXT_texture_filter_anisotropic', 'MAX_TEXTURE_MAX_ANISOTROPY_EXT'],
  ['WEBGL_draw_buffers', 'MAX_COLOR_ATTACHMENTS_WEBGL'],
  ['WEBGL_draw_buffers', 'MAX_DRAW_BUFFERS_WEBGL'],
  ['OES_standard_derivatives', 'FRAGMENT_SHADER_DERIVATIVE_HINT_OES'],
  ['OVR_multiview2', 'MAX_VIEWS_OVR'],
  ['WEBGL_clip_cull_distance', 'MAX_CLIP_DISTANCES_WEBGL'],
  ['WEBGL_clip_cull_distance', 'MAX_CULL_DISTANCES_WEBGL'],
  ['WEBGL_clip_cull_distance', 'MAX_COMBINED_CLIP_AND_CULL_DISTANCES_WEBGL'],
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

const CONSTANT_NAME = /^[A-Z0-9_]+$/;

/** A `getParameter` result: typed arrays become arrays; WebGL objects are recorded as `null`. */
export type GlValue = string | number | boolean | null | ReadonlyArray<number | boolean | null>;

export interface GlParamsRaw {
  readonly contextAttributes: Readonly<Record<string, string | number | boolean | null>> | null;
  readonly parameters: Readonly<Record<string, GlValue>>;
  /** From `WEBGL_debug_renderer_info`; `null` where it was not queried (Gecko) or is missing. */
  readonly unmaskedVendor: string | null;
  readonly unmaskedRenderer: string | null;
  readonly debugRendererInfoQueried: boolean;
  /** `getSupportedExtensions()` in reported order (Brave farbles this list). */
  readonly extensions: readonly string[] | null;
  /** Constant names exposed by each enabled extension (FingerprintJS extension parameters). */
  readonly extensionConstants: Readonly<Record<string, readonly string[]>>;
  readonly extensionParameters: Readonly<Record<string, GlValue>>;
  /** `[rangeMin, rangeMax, precision]` per `SHADER.PRECISION`. */
  readonly shaderPrecisions: Readonly<Record<string, readonly (number | null)[] | null>>;
  /** Constant names on the context prototype, in enumeration order (engine and version evidence). */
  readonly constantNames: readonly string[];
}

/** Raw value of render.webgl-params (catalog R6). */
export interface WebglParamsRaw {
  readonly webgl: GlParamsRaw | null;
  readonly webgl2: GlParamsRaw | null;
  /**
   * A context with `failIfMajorPerformanceCaveat: true` could not be created although a default
   * one could: software rendering or a blocklisted GPU. `null` when WebGL is unavailable.
   */
  readonly majorPerformanceCaveat: boolean | null;
}

function value(raw: unknown): GlValue {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' || typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return finiteOrNull(raw);
  if (ArrayBuffer.isView(raw) && !(raw instanceof DataView)) {
    return Array.from(raw as unknown as ArrayLike<number>, finiteOrNull);
  }
  if (Array.isArray(raw)) {
    return raw.map((item) =>
      typeof item === 'boolean' ? item : typeof item === 'number' ? finiteOrNull(item) : null,
    );
  }
  return null;
}

const enumOf = (target: unknown, name: string): number | null => {
  const code = readProp(target, name);
  return typeof code === 'number' ? code : null;
};

function read(gl: GL, names: readonly string[], into: Record<string, GlValue>): void {
  for (const name of names) {
    const code = enumOf(gl, name);
    if (code === null) continue;
    try {
      into[name] = value(gl.getParameter(code));
    } catch {
      into[name] = null;
    }
  }
}

function constantNames(target: object): string[] {
  const proto = Object.getPrototypeOf(target) as object | null;
  return proto ? Object.keys(proto).filter((key) => CONSTANT_NAME.test(key)) : [];
}

function primitiveRecord(raw: unknown): Record<string, string | number | boolean | null> | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of Object.entries(raw)) {
    out[key] =
      typeof item === 'string' || typeof item === 'boolean'
        ? item
        : typeof item === 'number'
          ? finiteOrNull(item)
          : null;
  }
  return out;
}

export function glParams(gl: GL, global: object, webgl2: boolean): GlParamsRaw {
  const parameters: Record<string, GlValue> = {};
  read(gl, WEBGL1_PARAMETERS, parameters);
  if (webgl2) read(gl, WEBGL2_PARAMETERS, parameters);

  const shaderPrecisions: Record<string, readonly (number | null)[] | null> = {};
  for (const shader of SHADER_TYPES) {
    for (const precision of PRECISION_TYPES) {
      const shaderCode = enumOf(gl, shader);
      const precisionCode = enumOf(gl, precision);
      let format: WebGLShaderPrecisionFormat | null = null;
      try {
        format =
          shaderCode !== null && precisionCode !== null
            ? gl.getShaderPrecisionFormat(shaderCode, precisionCode)
            : null;
      } catch {
        format = null;
      }
      shaderPrecisions[`${shader}.${precision}`] = format
        ? [format.rangeMin, format.rangeMax, format.precision].map(finiteOrNull)
        : null;
    }
  }

  const extensions = gl.getSupportedExtensions();
  const avoided = avoidedExtensions(global);
  const extensionConstants: Record<string, string[]> = {};
  const enabled = new Map<string, object>();
  for (const name of extensions ?? []) {
    if (avoided.includes(name)) continue;
    let extension: unknown = null;
    try {
      extension = gl.getExtension(name);
    } catch {
      extension = null;
    }
    if (typeof extension !== 'object' || extension === null) continue;
    enabled.set(name, extension);
    extensionConstants[name] = constantNames(extension);
  }

  const extensionParameters: Record<string, GlValue> = {};
  for (const [extensionName, constant] of EXTENSION_PARAMETERS) {
    const code = enumOf(enabled.get(extensionName), constant);
    if (code === null) continue;
    try {
      extensionParameters[constant] = value(gl.getParameter(code));
    } catch {
      extensionParameters[constant] = null;
    }
  }

  const debugInfo = enabled.get('WEBGL_debug_renderer_info');
  const unmasked = (constant: string): string | null => {
    const code = enumOf(debugInfo, constant);
    if (code === null) return null;
    try {
      const result: unknown = gl.getParameter(code);
      return typeof result === 'string' ? result : null;
    } catch {
      return null;
    }
  };

  return {
    contextAttributes: primitiveRecord(gl.getContextAttributes()),
    parameters,
    unmaskedVendor: unmasked('UNMASKED_VENDOR_WEBGL'),
    unmaskedRenderer: unmasked('UNMASKED_RENDERER_WEBGL'),
    debugRendererInfoQueried: debugInfo !== undefined,
    extensions,
    extensionConstants,
    extensionParameters,
    shaderPrecisions,
    constantNames: constantNames(gl),
  };
}

const contexts = new GlContexts();

export const webglParamsCollector: Collector<WebglParamsRaw> = {
  id: 'render.webgl-params',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 3000,
  supports: webglSupported,
  async collect({ env }) {
    const collectOne = (kind: 'webgl' | 'webgl2'): GlParamsRaw | null => {
      const created = contexts.create(env.global, kind);
      if (!created) return null;
      try {
        return glParams(created.gl, env.global, kind === 'webgl2');
      } finally {
        contexts.release(created.gl);
      }
    };
    const webgl = collectOne('webgl');
    // Without WebGL 1 the other attempts would fail too, each with a console warning in Firefox.
    if (!webgl) return { webgl: null, webgl2: null, majorPerformanceCaveat: null };
    const webgl2 = collectOne('webgl2');
    const strict = contexts.create(env.global, 'webgl', { failIfMajorPerformanceCaveat: true });
    if (strict) contexts.release(strict.gl);
    return { webgl, webgl2, majorPerformanceCaveat: strict === null };
  },
  async cleanup() {
    contexts.releaseAll();
  },
};
