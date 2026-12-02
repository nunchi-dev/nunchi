import type { CollectContext, Collector, SignalError } from '../../core/types.js';
import { emitBlob, MEDIA_TYPE } from '../_shared/blob.js';
import { errorOf } from '../_shared/util.js';
import { CrossSiteCanvasProbe, type SceneHashes } from './canvasProbe.js';
import { CANVAS_SCENES, type CanvasScene, knownAnswerDeviation } from './canvasScenes.js';
import { context2d, createCanvas, pngBytes, rgbaBytes } from './canvasSurface.js';

/** One rendered scene. The PNG and RGBA bytes travel as blobs named by these addresses. */
export interface CanvasVariantRaw {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly pngSha256: string | null;
  readonly rgbaSha256: string | null;
  readonly error: SignalError | null;
}

/** FingerprintJS winding probe: `isPointInPath` with the even-odd rule. */
export interface WindingRaw {
  readonly name: 'winding';
  readonly winding: boolean | null;
  readonly error: SignalError | null;
}

/** Raw value of render.canvas2d (catalog R1). */
export interface Canvas2dRaw {
  readonly variants: readonly (CanvasVariantRaw | WindingRaw)[];
  /** Pixels of the known-answer scene that differ from the exact expected pattern. */
  readonly knownAnswerDeviation: number | null;
  /** The cross-site frame rendered a scene differently; `null` when the probe is off or failed. */
  readonly crossSiteDiffers: boolean | null;
  /** Hashes reported by the cross-site frame, kept as evidence for the comparison. */
  readonly crossSiteVariants: readonly SceneHashes[] | null;
}

/** Per-run budget without the probe. First text rendering in a Firefox worker alone takes ~1.5 s. */
export const CANVAS_TIMEOUT_MS = 3000;
/** The probe frame's first answer needs a page load plus a module import (~1.3 s in Firefox). */
export const DEFAULT_CROSS_SITE_TIMEOUT_MS = 3000;

export interface CanvasCollectorOptions {
  /**
   * URL of a page on another site (eTLD+1) that calls `installCanvasProbe()`. When set, the
   * collector loads it in a hidden iframe (a network request) and compares scene hashes.
   */
  readonly crossSiteProbeUrl?: string;
  readonly crossSiteTimeoutMs?: number;
}

function winding(global: object): WindingRaw {
  try {
    const canvas = createCanvas(global, 1, 1);
    const context = canvas ? context2d(canvas) : null;
    if (!context) return { name: 'winding', winding: null, error: null };
    context.rect(0, 0, 10, 10);
    context.rect(2, 2, 6, 6);
    return { name: 'winding', winding: !context.isPointInPath(5, 5, 'evenodd'), error: null };
  } catch (error) {
    return { name: 'winding', winding: null, error: errorOf(error) };
  }
}

async function renderScene(
  ctx: CollectContext,
  scene: CanvasScene,
): Promise<{ variant: CanvasVariantRaw; rgba: Uint8Array | null }> {
  const base = { name: scene.name, width: scene.width, height: scene.height };
  try {
    const canvas = createCanvas(ctx.env.global, scene.width, scene.height);
    const context = canvas ? context2d(canvas) : null;
    if (!canvas || !context) throw new Error('2d context is not available');
    scene.draw(context);
    const png = await emitBlob(ctx, MEDIA_TYPE.png, await pngBytes(canvas));
    const pixels = rgbaBytes(context, scene.width, scene.height);
    const rgba = await emitBlob(ctx, MEDIA_TYPE.rgba8, pixels);
    return {
      variant: { ...base, pngSha256: png.sha256, rgbaSha256: rgba.sha256, error: null },
      rgba: pixels,
    };
  } catch (error) {
    return {
      variant: { ...base, pngSha256: null, rgbaSha256: null, error: errorOf(error) },
      rgba: null,
    };
  }
}

function differs(own: readonly CanvasVariantRaw[], remote: readonly SceneHashes[]): boolean | null {
  let compared = 0;
  for (const variant of own) {
    const other = remote.find((item) => item.name === variant.name);
    if (!other || variant.pngSha256 === null || other.pngSha256 === null) continue;
    compared++;
    if (variant.pngSha256 !== other.pngSha256 || variant.rgbaSha256 !== other.rgbaSha256)
      return true;
  }
  return compared > 0 ? false : null;
}

/**
 * Canvas 2D fingerprint with three noise tests (plan §4.4 R1): the runner renders twice
 * (`repeat: 2`, per-call noise), the known-answer scene checks exact pixels (noise on simple
 * scenes), and the optional cross-site frame catches per-site seeded noise.
 */
export function createCanvasCollector(
  options: CanvasCollectorOptions = {},
): Collector<Canvas2dRaw> {
  const probeTimeoutMs = options.crossSiteTimeoutMs ?? DEFAULT_CROSS_SITE_TIMEOUT_MS;
  const probe = options.crossSiteProbeUrl
    ? new CrossSiteCanvasProbe(options.crossSiteProbeUrl, probeTimeoutMs)
    : null;
  return {
    id: 'render.canvas2d',
    version: 1,
    tier: 'T1',
    stability: 'S',
    cost: 'medium',
    contexts: ['window', 'worker'],
    timeoutMs: probe ? CANVAS_TIMEOUT_MS + probeTimeoutMs : CANVAS_TIMEOUT_MS,
    repeat: 2,
    supports: (env) => createCanvas(env.global, 1, 1) !== null,
    async collect(ctx) {
      const variants: CanvasVariantRaw[] = [];
      let deviation: number | null = null;
      for (const scene of CANVAS_SCENES) {
        const { variant, rgba } = await renderScene(ctx, scene);
        variants.push(variant);
        if (scene.name === 'known-answer' && rgba) deviation = knownAnswerDeviation(rgba);
      }
      const remote = probe
        ? await probe.hashes(
            ctx.env.global,
            variants.map((variant) => variant.name),
            ctx.signal,
          )
        : null;
      return {
        variants: [...variants, winding(ctx.env.global)],
        knownAnswerDeviation: deviation,
        crossSiteDiffers: remote ? differs(variants, remote) : null,
        crossSiteVariants: remote,
      };
    },
    async cleanup() {
      probe?.remove();
    },
  };
}

/** Default instance without the cross-site probe (it needs an operator-hosted page). */
export const canvas2dCollector: Collector<Canvas2dRaw> = createCanvasCollector();
