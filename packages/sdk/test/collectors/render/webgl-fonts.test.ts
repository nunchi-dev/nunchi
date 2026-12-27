import { describe, expect, it } from 'vitest';
import { CLIENTJS_FONTS, THUMBMARK_FONTS } from '../../../src/collectors/render/fontLibraries.js';
import {
  candidateFonts,
  FPJS_FONTS,
  KOREAN_FONTS,
} from '../../../src/collectors/render/fontLists.js';
import { FONTS_PARAMS, fontsCollector } from '../../../src/collectors/render/fonts.js';
import {
  FPJS_EXTENSION_PARAMETER_CODES,
  FPJS_PARAMETER_CODES,
  webglParamsCollector,
} from '../../../src/collectors/render/webgl.js';
import { GlContexts } from '../../../src/collectors/render/webglContext.js';
import { THUMBMARK_WEBGL, webglImageCollector } from '../../../src/collectors/render/webglImage.js';
import { runCollector } from '../../../src/core/runner.js';
import { fakeEnvironment } from '../../fake-env.js';
import { testContext } from '../_shared/context.js';

describe('render.fonts candidate lists (R4)', () => {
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

  it('puts every probe list inline in the registry params (W9 decision)', () => {
    const sets = FONTS_PARAMS.probeSets;
    expect(Object.keys(sets)).toEqual(['nunchi', 'fpjs-52', 'thumbmark-90', 'clientjs']);
    expect(sets['fpjs-52'].fonts).toEqual(FPJS_FONTS);
    expect(sets['thumbmark-90'].fonts).toEqual(THUMBMARK_FONTS);
    expect(sets.clientjs.fonts).toEqual(CLIENTJS_FONTS);
    expect(sets.nunchi.fonts).toEqual(candidateFonts());
    expect(THUMBMARK_FONTS).toHaveLength(89);
    expect(CLIENTJS_FONTS).toHaveLength(231);
    for (const list of [THUMBMARK_FONTS, CLIENTJS_FONTS]) {
      expect(new Set(list).size).toBe(list.length);
    }
    expect(fontsCollector.version).toBe(2);
  });
});

// WebGL 1 enums used by the fake (WebGL 1.0 specification values).
const GL_ENUMS = {
  DEPTH_TEST: 2929,
  MAX_TEXTURE_SIZE: 3379,
  MAX_VIEWPORT_DIMS: 3386,
  VENDOR: 7936,
  RENDERER: 7937,
  VERSION: 7938,
  ALIASED_LINE_WIDTH_RANGE: 33902,
  FRAGMENT_SHADER: 35632,
  VERTEX_SHADER: 35633,
  SHADING_LANGUAGE_VERSION: 35724,
  LOW_FLOAT: 36336,
  MEDIUM_FLOAT: 36337,
  HIGH_FLOAT: 36338,
  LOW_INT: 36339,
  MEDIUM_INT: 36340,
  HIGH_INT: 36341,
  lowercaseIgnored: 1,
} as const;

/** A WebGL 1 context fake whose prototype carries the enums, as real contexts do. */
function fakeGl(extensions: readonly string[]) {
  const enabled: string[] = [];
  const lost: string[] = [];
  const gl = Object.create({ ...GL_ENUMS }) as Record<string, unknown>;
  const values: Record<number, unknown> = {
    7936: 'WebKit',
    7937: 'WebKit WebGL',
    7938: 'WebGL 1.0',
    35724: 'WebGL GLSL ES 1.0',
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
    getSupportedExtensions: () => [...extensions],
    getExtension: (name: string) => {
      enabled.push(name);
      if (name === 'WEBGL_lose_context') return { loseContext: () => lost.push('lost') };
      if (name === 'WEBGL_debug_renderer_info') {
        return Object.create({ UNMASKED_VENDOR_WEBGL: 37445, UNMASKED_RENDERER_WEBGL: 37446 });
      }
      if (name === 'EXT_texture_filter_anisotropic') {
        return Object.create({
          MAX_TEXTURE_MAX_ANISOTROPY_EXT: 34047,
          TEXTURE_MAX_ANISOTROPY_EXT: 34046,
        });
      }
      if (name === 'OES_unavailable') return null;
      return Object.create({});
    },
    getShaderPrecisionFormat: () => ({ rangeMin: 127, rangeMax: 127, precision: 23 }),
    getContextAttributes: () => ({ antialias: true, powerPreference: 'default' }),
  });
  return { gl, enabled, lost };
}

const CHROMIUM = {
  navigator: {
    vendor: 'Google Inc.',
    webkitPersistentStorage: {},
    webkitTemporaryStorage: {},
  },
  webkitResolveLocalFileSystemURL: () => undefined,
  BatteryManager: () => undefined,
};
const GECKO = {
  navigator: { vendor: '', buildID: '20181001000000' },
  onmozfullscreenchange: null,
  mozInnerScreenX: 0,
  CSSMozDocumentRule: () => undefined,
  CanvasCaptureMediaStream: () => undefined,
};

/** A window-like global whose canvases return `gl` for the given context types. */
function glWindow(engine: object, gl: unknown, types: readonly string[] = ['webgl']) {
  const requested: string[] = [];
  const global = {
    ...engine,
    WebGLRenderingContext: () => undefined,
    document: {
      documentElement: { style: {} },
      createElement: () => ({
        width: 300,
        height: 150,
        getContext: (type: string) => {
          requested.push(type);
          return types.includes(type) ? gl : null;
        },
      }),
    },
  };
  return { global, requested };
}

describe('render.webgl-params (R6, FingerprintJS shape)', () => {
  const extensions = [
    'EXT_texture_filter_anisotropic',
    'WEBGL_debug_renderer_info',
    'WEBGL_polygon_mode',
    'OES_unavailable',
  ];

  it('records the FingerprintJS lists: 80 parameter codes and 10 extension codes', () => {
    expect(new Set(FPJS_PARAMETER_CODES).size).toBe(80);
    expect(FPJS_EXTENSION_PARAMETER_CODES).toHaveLength(10);
    expect(webglParamsCollector.params).toMatchObject({
      contextTypes: ['webgl', 'experimental-webgl'],
      canvas: { width: 300, height: 150 },
    });
  });

  it('reads basics, constants, parameters and extensions as FingerprintJS does', async () => {
    const { gl, enabled, lost } = fakeGl(extensions);
    const { global } = glWindow(CHROMIUM, gl);
    const raw = await webglParamsCollector.collect(testContext(global));
    expect(raw).toMatchObject({
      contextType: 'webgl',
      getParameterIsFunction: true,
      debugRendererInfo: 'available',
      version: 'WebGL 1.0',
      vendor: 'WebKit',
      renderer: 'WebKit WebGL',
      shadingLanguageVersion: 'WebGL GLSL ES 1.0',
      unmaskedVendor: 'Google Inc. (Intel)',
      unmaskedRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics)',
      contextAttributes: [
        ['antialias', true],
        ['powerPreference', 'default'],
      ],
      error: null,
    });
    // Constant-like keys only, in prototype order, with their codes.
    expect(raw.constants).toContainEqual(['MAX_TEXTURE_SIZE', 3379]);
    expect(raw.constants?.map(([name]) => name)).not.toContain('lowercaseIgnored');
    expect(raw.parameters).toMatchObject({
      3379: 16384,
      3386: { $js: 'Int32Array', v: [32767, 32767] },
      33902: { $js: 'Float32Array', v: [1, 'Infinity'] },
      2929: false,
    });
    expect(raw.extensionConstants).toEqual({
      EXT_texture_filter_anisotropic: [
        ['MAX_TEXTURE_MAX_ANISOTROPY_EXT', 34047, 16],
        ['TEXTURE_MAX_ANISOTROPY_EXT', 34046],
      ],
      WEBGL_debug_renderer_info: [
        ['UNMASKED_VENDOR_WEBGL', 37445],
        ['UNMASKED_RENDERER_WEBGL', 37446],
      ],
      WEBGL_polygon_mode: 'skipped',
      OES_unavailable: null,
    });
    expect(enabled).not.toContain('WEBGL_polygon_mode');
    expect(raw.shaderPrecisions?.['FRAGMENT_SHADER.HIGH_FLOAT']).toEqual([127, 127, 23]);
    expect(Object.keys(raw.shaderPrecisions ?? {})).toHaveLength(12);
    // The context is released: once after FingerprintJS's reads, once per extra context.
    expect(lost.length).toBeGreaterThanOrEqual(1);
  });

  it('skips the deprecated debug extension on Gecko and keeps polygon mode there', async () => {
    const { gl, enabled } = fakeGl(extensions);
    const { global } = glWindow(GECKO, gl);
    const raw = await webglParamsCollector.collect(testContext(global));
    expect(raw.debugRendererInfo).toBe('skipped');
    expect(raw.unmaskedRenderer).toBeNull();
    expect(raw.extensionConstants?.WEBGL_debug_renderer_info).toBe('skipped');
    expect(raw.extensionConstants?.WEBGL_polygon_mode).toEqual([]);
    expect(enabled).not.toContain('WEBGL_debug_renderer_info');
  });

  it('falls back to experimental-webgl on the same canvas', async () => {
    const { gl } = fakeGl([]);
    const { global, requested } = glWindow(CHROMIUM, gl, ['experimental-webgl']);
    const raw = await webglParamsCollector.collect(testContext(global));
    expect(raw.contextType).toBe('experimental-webgl');
    expect(requested.slice(0, 2)).toEqual(['webgl', 'experimental-webgl']);
  });

  it('stops after the FingerprintJS attempts when there is no WebGL at all', async () => {
    const { global, requested } = glWindow(CHROMIUM, null, []);
    const raw = await webglParamsCollector.collect(testContext(global));
    expect(raw).toEqual({
      contextType: null,
      error: null,
      webgl2: null,
      majorPerformanceCaveat: null,
    });
    expect(requested).toEqual(['webgl', 'experimental-webgl']);
  });
});

describe('render.webgl-image (R7) in a browser without WebGL', () => {
  // Headless Firefox on Linux has the WebGL interface but creates no context (no GPU, no
  // software GL), as do browsers with a blocklisted driver or WebGL turned off. The collector
  // used to reject there, so the runner reported a failed signal with no record (and W1's smoke
  // run of every T1 collector failed on the Linux CI runner).
  const noGl = () => {
    const { global, requested } = glWindow(GECKO, null, []);
    return { requested, env: fakeEnvironment(global) };
  };
  const run = (env: ReturnType<typeof fakeEnvironment>) =>
    runCollector(webglImageCollector, { env, context: 'window', consentTier: 'T1' });

  it('records every variant with the error instead of failing the signal', async () => {
    const { env } = noGl();
    const result = await run(env);
    expect(result).toMatchObject({ ok: true, err: null, runs: 2, stableAcrossRuns: true });
    const error = { name: 'Error', message: 'WebGL is not available' };
    // `contextType: null` is the marker readers test (W9's ThumbmarkJS adapter turns it into the
    // library's own `{ webgl: 'unsupported' }`), not the error text (review sdk-render-r3-1).
    expect(result.raw).toEqual({
      contextType: null,
      variants: [
        {
          name: 'blend-triangles',
          width: 128,
          height: 64,
          rowOrder: 'bottom-up',
          pngSha256: null,
          rgbaSha256: null,
          antialias: null,
          error,
        },
        ...Array.from({ length: THUMBMARK_WEBGL.runs }, (_, index) => ({
          name: 'thumbmark',
          run: index,
          width: 200,
          height: 100,
          rgbaSha256: null,
          rowOrder: 'bottom-up',
          error,
        })),
      ],
      pngCore: [],
    });
  });

  it('names the context type when the browser does create one', async () => {
    // A context whose every call succeeds and draws nothing: enough for both procedures to run.
    const gl = new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === 'getContextAttributes') return () => ({ antialias: true });
          if (key === 'getExtension') return () => null;
          return typeof key === 'string' ? () => true : undefined;
        },
      },
    );
    const global = {
      WebGLRenderingContext: () => undefined,
      document: {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: (type: string) => (type === 'webgl' ? gl : null),
          toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
        }),
      },
    };
    const result = await run(fakeEnvironment(global));
    expect(result.ok).toBe(true);
    const raw = result.raw as { contextType: unknown; variants: Array<Record<string, unknown>> };
    expect(raw.contextType).toBe('webgl');
    expect(raw.variants.map((variant) => [variant.name, variant.error])).toEqual([
      ['blend-triangles', null],
      ['thumbmark', null],
      ['thumbmark', null],
      ['thumbmark', null],
    ]);
    for (const variant of raw.variants) expect(variant.rgbaSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('asks for a context once per collection, since every failed attempt logs a warning in Firefox', async () => {
    const { env, requested } = noGl();
    await run(env);
    // One attempt for both variants and both runs of `repeat`...
    expect(requested).toEqual(['webgl']);
    // ...and a fresh one in the next collection: the answer is not kept beyond cleanup().
    await run(env);
    expect(requested).toEqual(['webgl', 'webgl']);
  });
});

describe('WebGL context release (plan §7.5)', () => {
  it('releases every context it creates with WEBGL_lose_context, on every engine', () => {
    const lost: string[] = [];
    const global = {
      InternalError: Error,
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
    if (second) {
      contexts.release(second.gl);
      contexts.release(second.gl);
    }
    contexts.releaseAll();
    expect(lost).toEqual(['webgl2', 'webgl']);
  });
});
