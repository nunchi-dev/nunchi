import type { CollectContext, SignalError } from '../../core/types.js';
import { emitBlob, MEDIA_TYPE } from '../_shared/blob.js';
import { type PngCoreEntry, PngCores } from '../_shared/pngCore.js';
import {
  EVENT_LOOP_TIMEOUT_MS,
  errorOf,
  type ParamCollector,
  stopIfAborted,
  yieldOrAbort,
} from '../_shared/util.js';
import { pngBytes } from './canvasSurface.js';
import { type GL, GlContexts, webglSupported } from './webglContext.js';

/** W2's scene: two blended triangles under a fragment shader full of transcendental functions. */
export const WEBGL_SCENE = Object.freeze({
  width: 128,
  height: 64,
  vertexShader: `attribute vec2 position;
attribute vec3 color;
varying vec3 vColor;
varying vec2 vPosition;
void main() {
  vColor = color;
  vPosition = position;
  gl_Position = vec4(position, 0.0, 1.0);
}`,
  fragmentShader: `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec3 vColor;
varying vec2 vPosition;
void main() {
  float r = length(vPosition);
  float wave = sin(vPosition.x * 37.0) * cos(vPosition.y * 23.0) + exp(-r * 3.0)
    + atan(vPosition.y, vPosition.x) * 0.1;
  gl_FragColor = vec4(fract(vColor * (wave * 3.7 + 1.3)), 0.85);
}`,
  /** Two overlapping triangles (x, y, r, g, b), blended over the clear colour. */
  vertices: [
    -0.9, -0.8, 1, 0.2, 0.1, 0.8, -0.6, 0.1, 1, 0.3, 0.1, 0.9, 0.2, 0.3, 1, -0.7, 0.7, 0.9, 0.9,
    0.1, 0.7, 0.8, 0.1, 0.6, 0.9, 0.2, -0.9, 0.5, 0.5, 0.5,
  ],
  clearColor: [0.1, 0.2, 0.3, 1],
});

/**
 * ThumbmarkJS 1.13.0 `getWebGL` (MIT, Copyright (c) 2024 Ilkka): 137 spokes drawn as lines on a
 * 200×100 canvas, three runs from one context (W9 adapter input). Shader sources as in ThumbmarkJS.
 */
export const THUMBMARK_WEBGL = Object.freeze({
  width: 200,
  height: 100,
  spokes: 137,
  runs: 3,
  vertexShader: `
    attribute vec2 position;
    void main() {
        gl_Position = vec4(position, 0.0, 1.0);
    }
`,
  fragmentShader: `
    precision mediump float;
    void main() {
        gl_FragColor = vec4(0.812, 0.195, 0.553, 0.921); // Set line color
    }
`,
});

/** Registry `params` of render.webgl-image. */
export const WEBGL_IMAGE_PARAMS = Object.freeze({
  variants: ['blend-triangles', 'thumbmark'],
  scene: WEBGL_SCENE,
  thumbmark: THUMBMARK_WEBGL,
});

/** `readPixels` rows come bottom row first; the rgba8 blob keeps them in that order. */
type RowOrder = 'bottom-up';

export interface SceneImageVariant {
  readonly name: 'blend-triangles';
  readonly width: number;
  readonly height: number;
  readonly pngSha256: string | null;
  readonly rgbaSha256: string | null;
  readonly rowOrder: RowOrder;
  readonly antialias: boolean | null;
  readonly error: SignalError | null;
}

export interface ThumbmarkImageVariant {
  readonly name: 'thumbmark';
  readonly run: number;
  readonly width: number;
  readonly height: number;
  readonly rgbaSha256: string | null;
  readonly rowOrder: RowOrder;
  readonly error: SignalError | null;
}

/** The context type every variant asks for, as ThumbmarkJS `getWebGL` does. */
const CONTEXT_TYPE = 'webgl';

/** Raw value of render.webgl-image (catalog R7). Pixels travel as PNG and RGBA8 blobs. */
export interface WebglImageRaw {
  /**
   * The context type the images were drawn with, or `null` when the browser has the WebGL
   * interface but created no context (the meaning of render.webgl-params' `contextType`). Every
   * variant then carries the error and no image. Readers test this member, not the error text:
   * for such a browser ThumbmarkJS itself reports `{ webgl: 'unsupported' }` (W9's adapter,
   * review sdk-render-r3-1).
   */
  readonly contextType: typeof CONTEXT_TYPE | null;
  readonly variants: readonly (SceneImageVariant | ThumbmarkImageVariant)[];
  /**
   * Version 2: the core of each PNG the variants name, as render.canvas2d's `pngCore`: the
   * SHA-256 of its critical chunks and the ancillary chunks left out (Firefox's `deBG`).
   */
  readonly pngCore: readonly PngCoreEntry[];
}

function compile(gl: GL, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('createShader failed');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`shader compile failed: ${gl.getShaderInfoLog(shader) ?? ''}`);
  }
  return shader;
}

function drawScene(gl: GL): void {
  const program = gl.createProgram();
  if (!program) throw new Error('createProgram failed');
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, WEBGL_SCENE.vertexShader));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, WEBGL_SCENE.fragmentShader));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(program) ?? ''}`);
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(WEBGL_SCENE.vertices), gl.STATIC_DRAW);
  const stride = 5 * 4;
  const position = gl.getAttribLocation(program, 'position');
  const color = gl.getAttribLocation(program, 'color');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(color);
  gl.vertexAttribPointer(color, 3, gl.FLOAT, false, stride, 2 * 4);
  const [r = 0, g = 0, b = 0, a = 1] = WEBGL_SCENE.clearColor;
  gl.viewport(0, 0, WEBGL_SCENE.width, WEBGL_SCENE.height);
  gl.clearColor(r, g, b, a);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawArrays(gl.TRIANGLES, 0, WEBGL_SCENE.vertices.length / 5);
}

/** `readPixels` RGBA8 exactly as returned (bottom row first). */
function readPixels(gl: GL, width: number, height: number): Uint8Array<ArrayBuffer> {
  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  return pixels;
}

const contexts = new GlContexts();

/**
 * Set when the browser has the WebGL interface but gave no context in this collection (no GPU and
 * no software GL as in headless Firefox on Linux, a blocklisted driver, WebGL turned off).
 * Asking again would fail again, and Firefox logs a console warning for every failed attempt, so
 * the other variant and the second run of `repeat` reuse the answer; `cleanup()` clears it.
 */
let unavailable = false;

const thumbmarkVariant = (
  run: number,
  rgbaSha256: string | null,
  error: SignalError | null,
): ThumbmarkImageVariant => ({
  name: 'thumbmark',
  run,
  width: THUMBMARK_WEBGL.width,
  height: THUMBMARK_WEBGL.height,
  rgbaSha256,
  rowOrder: 'bottom-up',
  error,
});

/**
 * The variants of a browser that cannot create a WebGL context: each with the same error and no
 * image, under `contextType: null`. That is an observation like render.webgl-params'
 * `contextType: null`, not a failure of the collector (ADR 0002), so the signal still succeeds.
 */
function unavailableVariants(): (SceneImageVariant | ThumbmarkImageVariant)[] {
  const error = errorOf(new Error('WebGL is not available'));
  return [
    {
      name: 'blend-triangles',
      width: WEBGL_SCENE.width,
      height: WEBGL_SCENE.height,
      rowOrder: 'bottom-up',
      pngSha256: null,
      rgbaSha256: null,
      antialias: null,
      error,
    },
    ...Array.from({ length: THUMBMARK_WEBGL.runs }, (_, run) => thumbmarkVariant(run, null, error)),
  ];
}

/** The scene's variant, or `null` when no context could be created. */
async function sceneVariant(
  ctx: CollectContext,
  cores: PngCores,
): Promise<SceneImageVariant | null> {
  const { width, height } = WEBGL_SCENE;
  const base = { name: 'blend-triangles', width, height, rowOrder: 'bottom-up' } as const;
  const created = contexts.create(
    ctx.env.global,
    CONTEXT_TYPE,
    { preserveDrawingBuffer: true },
    width,
    height,
  );
  if (!created) return null;
  try {
    drawScene(created.gl);
    const rgba = await emitBlob(ctx, MEDIA_TYPE.rgba8, readPixels(created.gl, width, height));
    const bytes = await pngBytes(created.canvas);
    const png = await emitBlob(ctx, MEDIA_TYPE.png, bytes);
    await cores.add(png.sha256, bytes);
    return {
      ...base,
      pngSha256: png.sha256,
      rgbaSha256: rgba.sha256,
      antialias: created.gl.getContextAttributes()?.antialias ?? null,
      error: null,
    };
  } catch (error) {
    return { ...base, pngSha256: null, rgbaSha256: null, antialias: null, error: errorOf(error) };
  } finally {
    contexts.release(created.gl);
  }
}

/** ThumbmarkJS `getWebGL`, mirrored step by step; the pixels of each run are read as returned. */
async function thumbmarkVariants(ctx: CollectContext): Promise<ThumbmarkImageVariant[]> {
  const { width, height, spokes, runs } = THUMBMARK_WEBGL;
  const created = contexts.create(ctx.env.global, CONTEXT_TYPE, {}, width, height);
  if (!created) {
    const error = errorOf(new Error('WebGL is not available'));
    return Array.from({ length: runs }, (_, run) => thumbmarkVariant(run, null, error));
  }
  const { gl } = created;
  const out: ThumbmarkImageVariant[] = [];
  try {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vs || !fs || !program) throw new Error('shader or program creation failed');
    gl.shaderSource(vs, THUMBMARK_WEBGL.vertexShader);
    gl.compileShader(vs);
    gl.shaderSource(fs, THUMBMARK_WEBGL.fragmentShader);
    gl.compileShader(fs);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    const vertices = new Float32Array(spokes * 4);
    const step = (2 * Math.PI) / spokes;
    for (let i = 0; i < spokes; i++) {
      const angle = i * step;
      vertices[i * 4] = 0;
      vertices[i * 4 + 1] = 0;
      vertices[i * 4 + 2] = Math.cos(angle) * (width / 2);
      vertices[i * 4 + 3] = Math.sin(angle) * (height / 2);
    }
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    for (let run = 0; run < runs; run++) {
      stopIfAborted(ctx.signal);
      try {
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        const position = gl.getAttribLocation(program, 'position');
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
        gl.viewport(0, 0, width, height);
        gl.clearColor(0.0, 0.0, 0.0, 1.0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.LINES, 0, spokes * 2);
        const pixels = readPixels(gl, width, height);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        gl.useProgram(null);
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.clearColor(0.0, 0.0, 0.0, 0.0);
        const rgba = await emitBlob(ctx, MEDIA_TYPE.rgba8, pixels);
        out.push(thumbmarkVariant(run, rgba.sha256, null));
      } catch (error) {
        out.push(thumbmarkVariant(run, null, errorOf(error)));
      }
    }
    return out;
  } catch (error) {
    const failed = errorOf(error);
    for (let run = out.length; run < runs; run++) out.push(thumbmarkVariant(run, null, failed));
    return out;
  } finally {
    contexts.release(gl);
  }
}

export const webglImageCollector: ParamCollector<WebglImageRaw> = {
  id: 'render.webgl-image',
  version: 2,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window', 'worker'],
  // Two contexts per run, each 0.7–1.5 s in a cold Firefox and more under CPU load, then pixels,
  // a PNG and blob hashes that each wait behind the other collectors of the run.
  timeoutMs: 2 * EVENT_LOOP_TIMEOUT_MS,
  repeat: 2,
  params: WEBGL_IMAGE_PARAMS,
  supports: webglSupported,
  async collect(ctx) {
    // Each context in its own task, never in the run's first one (see render.webgl-params).
    await yieldOrAbort(ctx.signal);
    if (unavailable) return { contextType: null, variants: unavailableVariants(), pngCore: [] };
    const cores = new PngCores();
    const scene = await sceneVariant(ctx, cores);
    if (!scene) {
      unavailable = true;
      return { contextType: null, variants: unavailableVariants(), pngCore: [] };
    }
    await yieldOrAbort(ctx.signal);
    const variants = [scene, ...(await thumbmarkVariants(ctx))];
    return { contextType: CONTEXT_TYPE, variants, pngCore: cores.entries(variants) };
  },
  async cleanup() {
    unavailable = false;
    contexts.releaseAll();
  },
};
