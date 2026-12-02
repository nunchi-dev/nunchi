import { describe, expect, it } from 'vitest';
import {
  candidateFonts,
  FPJS_FONTS,
  KOREAN_FONTS,
} from '../../../src/collectors/render/fontLists.js';
import { glParams } from '../../../src/collectors/render/webgl.js';
import { GlContexts } from '../../../src/collectors/render/webglContext.js';

describe('render.fonts candidate list (R4)', () => {
  it('starts with the FingerprintJS 52 and probes every family once (case-insensitive)', () => {
    const families = candidateFonts();
    expect(FPJS_FONTS).toHaveLength(52);
    expect(families.slice(0, 52)).toEqual(FPJS_FONTS);
    const lower = families.map((family) => family.toLowerCase());
    expect(new Set(lower).size).toBe(families.length);
    expect(lower.filter((family) => family === 'myriad pro')).toHaveLength(1);
  });

  it('covers Korean system, Hancom, Naver and designer fonts', () => {
    const families = candidateFonts();
    for (const family of [
      'Malgun Gothic',
      '맑은 고딕',
      '함초롬바탕',
      'HYGothic-Extra',
      'NanumGothic',
      'D2Coding',
      'Pretendard',
      'Apple SD Gothic Neo',
    ]) {
      expect(families, family).toContain(family);
    }
    expect(KOREAN_FONTS.length).toBeGreaterThan(40);
  });
});

/** A WebGL 1 context fake keyed by enum names. */
function fakeGl(extensions: string[]) {
  const enabled: string[] = [];
  const proto = {
    VENDOR: 0x1f00,
    RENDERER: 0x1f01,
    MAX_TEXTURE_SIZE: 0x0d33,
    MAX_VIEWPORT_DIMS: 0x0d3a,
    ALIASED_LINE_WIDTH_RANGE: 0x846e,
    DEPTH_TEST: 0x0b71,
    FRAGMENT_SHADER: 0x8b30,
    VERTEX_SHADER: 0x8b31,
    HIGH_FLOAT: 0x8df2,
  };
  const gl = Object.create(proto) as Record<string, unknown>;
  const values: Record<number, unknown> = {
    7936: 'WebKit',
    7937: 'WebKit WebGL',
    3379: 16384,
    3386: new Int32Array([32767, 32767]),
    33902: new Float32Array([1, Number.POSITIVE_INFINITY]),
    2929: false,
    37445: 'Google Inc. (Intel)',
    37446: 'ANGLE (Intel, Intel(R) UHD Graphics)',
    34047: 16,
  };
  Object.assign(gl, {
    getParameter: (code: number) => values[code] ?? null,
    getSupportedExtensions: () => extensions,
    getExtension: (name: string) => {
      enabled.push(name);
      if (name === 'WEBGL_debug_renderer_info') {
        return Object.create({ UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 });
      }
      if (name === 'EXT_texture_filter_anisotropic') {
        return Object.create({
          MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff,
          TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe,
        });
      }
      return Object.create({});
    },
    getShaderPrecisionFormat: () => ({ rangeMin: 127, rangeMax: 127, precision: 23 }),
    getContextAttributes: () => ({ antialias: true, powerPreference: 'default' }),
  });
  return { gl, enabled };
}

describe('render.webgl-params (R6)', () => {
  const extensions = [
    'EXT_texture_filter_anisotropic',
    'WEBGL_debug_renderer_info',
    'WEBGL_polygon_mode',
  ];

  it('reads parameters, converts typed arrays and keeps non-finite values out of JSON', () => {
    const { gl } = fakeGl(extensions);
    const raw = glParams(gl as unknown as WebGLRenderingContext, {}, false);
    expect(raw.parameters.MAX_TEXTURE_SIZE).toBe(16384);
    expect(raw.parameters.MAX_VIEWPORT_DIMS).toEqual([32767, 32767]);
    expect(raw.parameters.ALIASED_LINE_WIDTH_RANGE).toEqual([1, null]);
    expect(raw.parameters.DEPTH_TEST).toBe(false);
    expect(raw.extensionParameters.MAX_TEXTURE_MAX_ANISOTROPY_EXT).toBe(16);
    expect(raw.extensionConstants.EXT_texture_filter_anisotropic).toEqual([
      'MAX_TEXTURE_MAX_ANISOTROPY_EXT',
      'TEXTURE_MAX_ANISOTROPY_EXT',
    ]);
    expect(raw.shaderPrecisions['FRAGMENT_SHADER.HIGH_FLOAT']).toEqual([127, 127, 23]);
    expect(raw.constantNames).toContain('MAX_TEXTURE_SIZE');
  });

  it('reads unmasked strings outside Gecko but never enables WEBGL_polygon_mode there', () => {
    const { gl, enabled } = fakeGl(extensions);
    const raw = glParams(gl as unknown as WebGLRenderingContext, {}, false);
    expect(raw.unmaskedRenderer).toBe('ANGLE (Intel, Intel(R) UHD Graphics)');
    expect(raw.debugRendererInfoQueried).toBe(true);
    expect(enabled).not.toContain('WEBGL_polygon_mode');
  });

  it('skips the deprecated debug extension in Gecko, where RENDERER is already unmasked', () => {
    const { gl, enabled } = fakeGl(extensions);
    const raw = glParams(gl as unknown as WebGLRenderingContext, { InternalError: Error }, false);
    expect(enabled).not.toContain('WEBGL_debug_renderer_info');
    expect(raw.unmaskedRenderer).toBeNull();
    expect(raw.debugRendererInfoQueried).toBe(false);
  });

  it('releases every context it creates with WEBGL_lose_context', () => {
    const lost: string[] = [];
    const global = {
      document: {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: (kind: string) => ({
            getExtension: (name: string) =>
              name === 'WEBGL_lose_context' ? { loseContext: () => lost.push(kind) } : null,
          }),
        }),
      },
    };
    const contexts = new GlContexts();
    contexts.create(global, 'webgl');
    const second = contexts.create(global, 'webgl2');
    if (second) contexts.release(second.gl);
    contexts.releaseAll();
    expect(lost).toEqual(['webgl2', 'webgl']);
  });

  it('shrinks the drawing buffer instead of losing the context in Gecko (no console warning)', () => {
    const lost: string[] = [];
    const canvas = {
      width: 128,
      height: 64,
      getContext: () => ({
        getExtension: () => ({ loseContext: () => lost.push('lost') }),
      }),
    };
    const contexts = new GlContexts();
    const created = contexts.create(
      { InternalError: Error, document: { createElement: () => canvas } },
      'webgl',
      {},
      128,
      64,
    );
    if (created) contexts.release(created.gl);
    expect(lost).toEqual([]);
    expect([canvas.width, canvas.height]).toEqual([1, 1]);
  });
});
