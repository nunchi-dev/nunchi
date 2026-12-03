import type { CollectEnvironment } from '../../core/types.js';
import { globalFunction } from '../_shared/util.js';
import { type AnyCanvas, createCanvas } from './canvasSurface.js';

export type GL = WebGLRenderingContext | WebGL2RenderingContext;

/** Feature test without creating a context: the interface exists and a canvas can be made. */
export function webglSupported(env: CollectEnvironment): boolean {
  return (
    globalFunction(env.global, 'WebGLRenderingContext') !== null &&
    createCanvas(env.global, 1, 1) !== null
  );
}

/**
 * WebGL contexts opened by one collector, released when done (plan §7.5): browsers cap live
 * contexts (16 in Chromium) and evict the oldest with a console warning, so leaking contexts would
 * break the page's own WebGL. Every engine releases with `WEBGL_lose_context.loseContext()`; Gecko
 * logs "WebGL context was lost." for it, which the main session accepted (W1's
 * `KNOWN_ENGINE_WARNINGS`).
 */
export class GlContexts {
  readonly #open = new Set<GL>();

  create(
    global: object,
    kind: 'webgl' | 'webgl2',
    attributes: WebGLContextAttributes = {},
    width = 1,
    height = 1,
  ): { readonly canvas: AnyCanvas; readonly gl: GL } | null {
    const canvas = createCanvas(global, width, height);
    if (!canvas) return null;
    let gl: GL | null = null;
    try {
      gl = canvas.getContext(kind, attributes) as GL | null;
    } catch {
      gl = null;
    }
    if (!gl) return null;
    this.#open.add(gl);
    return { canvas, gl };
  }

  /** Tracks a context created elsewhere (the FingerprintJS creation sequence) for release. */
  adopt(gl: GL): void {
    this.#open.add(gl);
  }

  /** Idempotent: after a timeout `cleanup()` may release first and the run's `finally` second. */
  release(gl: GL): void {
    if (!this.#open.delete(gl)) return;
    try {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // Already lost.
    }
  }

  releaseAll(): void {
    for (const gl of [...this.#open]) this.release(gl);
  }
}
