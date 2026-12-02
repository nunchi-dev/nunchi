import type { Collector } from '../../core/types.js';
import { emitBlob, MEDIA_TYPE } from '../_shared/blob.js';
import { pngBytes } from './canvasSurface.js';
import { type GL, GlContexts, webglSupported } from './webglContext.js';

/** Registry `params` of render.webgl-image: scene size, shaders and geometry. */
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
  clearColor: [0.1, 0.2, 0.3, 1] as const,
});

/** Raw value of render.webgl-image (catalog R7). Pixels travel as PNG and RGBA8 blobs. */
export interface WebglImageRaw {
  readonly width: number;
  readonly height: number;
  readonly pngSha256: string;
  /** `readPixels` RGBA8 with rows flipped to top-first, like `getImageData`. */
  readonly rgbaSha256: string;
  readonly antialias: boolean | null;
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

function draw(gl: GL): void {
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
  const [r, g, b, a] = WEBGL_SCENE.clearColor;
  gl.viewport(0, 0, WEBGL_SCENE.width, WEBGL_SCENE.height);
  gl.clearColor(r, g, b, a);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawArrays(gl.TRIANGLES, 0, WEBGL_SCENE.vertices.length / 5);
}

/** `readPixels` returns the bottom row first; flip to the top-first order of the rgba8 format. */
function readTopDown(gl: GL, width: number, height: number): Uint8Array<ArrayBuffer> {
  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  const flipped = new Uint8Array(pixels.length);
  const row = width * 4;
  for (let y = 0; y < height; y++) {
    flipped.set(pixels.subarray(y * row, (y + 1) * row), (height - 1 - y) * row);
  }
  return flipped;
}

const contexts = new GlContexts();

export const webglImageCollector: Collector<WebglImageRaw> = {
  id: 'render.webgl-image',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window', 'worker'],
  timeoutMs: 2000,
  repeat: 2,
  supports: webglSupported,
  async collect(ctx) {
    const { width, height } = WEBGL_SCENE;
    const created = contexts.create(
      ctx.env.global,
      'webgl',
      { preserveDrawingBuffer: true },
      width,
      height,
    );
    if (!created) throw new Error('WebGL is not available');
    try {
      draw(created.gl);
      const rgba = await emitBlob(ctx, MEDIA_TYPE.rgba8, readTopDown(created.gl, width, height));
      const png = await emitBlob(ctx, MEDIA_TYPE.png, await pngBytes(created.canvas));
      return {
        width,
        height,
        pngSha256: png.sha256,
        rgbaSha256: rgba.sha256,
        antialias: created.gl.getContextAttributes()?.antialias ?? null,
      };
    } finally {
      contexts.release(created.gl);
    }
  },
  async cleanup() {
    contexts.releaseAll();
  },
};
