import type { CollectEnvironment } from '../../core/types.js';
import { globalFunction, isGecko } from '../_shared/util.js';
import { type AnyCanvas, createCanvas } from './canvasSurface.js';

export type GL = WebGLRenderingContext | WebGL2RenderingContext;

/** Feature test without creating a context: the interface exists and a canvas can be made. */
export function webglSupported(env: CollectEnvironment): boolean {
  return (
    globalFunction(env.global, 'WebGLRenderingContext') !== null &&
    createCanvas(env.global, 1, 1) !== null
  );
}

interface OpenContext {
  readonly canvas: AnyCanvas;
  readonly gecko: boolean;
}

/**
 * WebGL contexts opened by one collector, released when done (plan §7.5). Browsers cap live
 * contexts (16 in Chromium) and evict the oldest with a console warning, so leaking contexts
 * would break the page's own WebGL.
 *
 * - Chromium and WebKit: `WEBGL_lose_context.loseContext()` frees the context at once, silently.
 * - Gecko: `loseContext()` logs "WebGL context was lost." to the console, so the drawing buffer is
 *   shrunk to 1×1 instead and the context is left to garbage collection (Gecko allows hundreds
 *   of live contexts, so a short delay is harmless).
 */
export class GlContexts {
  readonly #open = new Map<GL, OpenContext>();

  create(
    global: object,
    kind: 'webgl' | 'webgl2',
    attributes: WebGLContextAttributes = {},
    width = 1,
    height = 1,
  ): { readonly canvas: AnyCanvas; readonly gl: GL } | null {
    const canvas = createCanvas(global, width, height);
    if (!canvas) return null;
    // No `experimental-webgl` retry: every engine in scope knows `webgl`, and each failed attempt
    // writes a console warning in Firefox.
    let gl: GL | null = null;
    try {
      gl = canvas.getContext(kind, attributes) as GL | null;
    } catch {
      gl = null;
    }
    if (!gl) return null;
    this.#open.set(gl, { canvas, gecko: isGecko(global) });
    return { canvas, gl };
  }

  /** Idempotent: after a timeout `cleanup()` may release first and the run's `finally` second. */
  release(gl: GL): void {
    const open = this.#open.get(gl);
    if (!open) return;
    this.#open.delete(gl);
    try {
      if (open.gecko) {
        open.canvas.width = 1;
        open.canvas.height = 1;
      } else {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    } catch {
      // Already lost.
    }
  }

  releaseAll(): void {
    for (const gl of [...this.#open.keys()]) this.release(gl);
  }
}

/**
 * Extensions not to enable in some engines because enabling them writes a console warning (plan
 * §7.5): Gecko deprecates `WEBGL_debug_renderer_info` (its RENDERER already returns the sanitized
 * unmasked string), Chromium and WebKit warn on `WEBGL_polygon_mode`. FingerprintJS avoids the same.
 */
export function avoidedExtensions(global: object): readonly string[] {
  return isGecko(global) ? ['WEBGL_debug_renderer_info'] : ['WEBGL_polygon_mode'];
}
