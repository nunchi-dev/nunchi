import type { CollectContext, SignalError } from '../../core/types.js';
import { emitBlob, MEDIA_TYPE } from '../_shared/blob.js';
import { errorOf, type ParamCollector } from '../_shared/util.js';
import {
  type ClientjsCanvasVariant,
  clientjsCanvas,
  type FpjsGeometryVariant,
  type FpjsTextVariant,
  fpjsCanvas,
  THUMBMARK_CANVAS_RUNS,
  type ThumbmarkCanvasVariant,
  thumbmarkCanvas,
} from './canvasLibraries.js';
import { CrossSiteCanvasProbe, type SceneHashes } from './canvasProbe.js';
import {
  CANVAS_SCENES,
  type CanvasScene,
  KNOWN_ANSWER,
  knownAnswerDeviation,
} from './canvasScenes.js';
import { context2d, createCanvas, pngBytes, rgbaBytes } from './canvasSurface.js';

/** One of W2's scenes. The PNG and RGBA bytes travel as blobs named by these addresses. */
export interface CanvasSceneVariant {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly pngSha256: string | null;
  readonly rgbaSha256: string | null;
  readonly error: SignalError | null;
}

export type CanvasVariant =
  | FpjsTextVariant
  | FpjsGeometryVariant
  | ThumbmarkCanvasVariant
  | ClientjsCanvasVariant
  | CanvasSceneVariant;

/** Raw value of render.canvas2d (catalog R1), version 2. */
export interface Canvas2dRaw {
  /** Library procedures first (FingerprintJS, ThumbmarkJS × 3, ClientJS), then W2's scenes. */
  readonly variants: readonly CanvasVariant[];
  /** Pixels of the known-answer scene that differ from the exact expected pattern. */
  readonly knownAnswerDeviation: number | null;
  /** The cross-site frame rendered a scene differently; `null` when the probe is off or failed. */
  readonly crossSiteDiffers: boolean | null;
  /** Hashes reported by the cross-site frame, kept as evidence for the comparison. */
  readonly crossSiteVariants: readonly SceneHashes[] | null;
}

/**
 * Per-run budget without the probe. Cold font loading dominates: the first text rendering in a
 * Firefox worker alone takes ~1.5 s, and WebKit on Linux with software rendering needs over 3 s
 * for the first run of all ten images.
 */
export const CANVAS_TIMEOUT_MS = 5000;
/** The probe frame's first answer needs a page load plus a module import (~1.3 s in Firefox). */
export const DEFAULT_CROSS_SITE_TIMEOUT_MS = 3000;

/** Registry `params` of render.canvas2d. */
export const CANVAS_PARAMS = Object.freeze({
  variants: [
    'fpjs-text',
    'fpjs-geometry',
    'thumbmark',
    'clientjs',
    ...CANVAS_SCENES.map((scene) => scene.name),
  ],
  thumbmarkRuns: THUMBMARK_CANVAS_RUNS,
  knownAnswer: KNOWN_ANSWER,
});

export interface CanvasCollectorOptions {
  /**
   * URL of a page on another site (eTLD+1) that calls `installCanvasProbe()`. When set, the
   * collector loads it in a hidden iframe (a network request) and compares W2's scene hashes.
   */
  readonly crossSiteProbeUrl?: string;
  readonly crossSiteTimeoutMs?: number;
}

async function renderScene(
  ctx: CollectContext,
  scene: CanvasScene,
): Promise<{ variant: CanvasSceneVariant; rgba: Uint8Array | null }> {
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

function differs(
  own: readonly CanvasSceneVariant[],
  remote: readonly SceneHashes[],
): boolean | null {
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
 * Canvas 2D fingerprint (plan §4.4 R1). The library procedures give W9's adapters their exact
 * inputs; W2's scenes add emoji, CJK, complex scripts and blending, and three noise tests: the
 * runner renders twice (`repeat: 2`, per-call noise), the known-answer scene checks exact pixels
 * (noise on simple scenes), and the optional cross-site frame catches per-site seeded noise. At
 * most 16 distinct blobs per run keep `blobRefs` within 32 over both runs.
 */
export function createCanvasCollector(
  options: CanvasCollectorOptions = {},
): ParamCollector<Canvas2dRaw> {
  const probeTimeoutMs = options.crossSiteTimeoutMs ?? DEFAULT_CROSS_SITE_TIMEOUT_MS;
  const probe = options.crossSiteProbeUrl
    ? new CrossSiteCanvasProbe(options.crossSiteProbeUrl, probeTimeoutMs)
    : null;
  return {
    id: 'render.canvas2d',
    version: 2,
    tier: 'T1',
    stability: 'S',
    cost: 'medium',
    contexts: ['window', 'worker'],
    timeoutMs: probe ? CANVAS_TIMEOUT_MS + probeTimeoutMs : CANVAS_TIMEOUT_MS,
    repeat: 2,
    params: CANVAS_PARAMS,
    supports: (env) => createCanvas(env.global, 1, 1) !== null,
    async collect(ctx) {
      const variants: CanvasVariant[] = [...(await fpjsCanvas(ctx))];
      for (let run = 0; run < THUMBMARK_CANVAS_RUNS; run++) {
        variants.push(await thumbmarkCanvas(ctx, run));
      }
      variants.push(await clientjsCanvas(ctx));
      const own: CanvasSceneVariant[] = [];
      let deviation: number | null = null;
      for (const scene of CANVAS_SCENES) {
        const { variant, rgba } = await renderScene(ctx, scene);
        own.push(variant);
        if (scene.name === 'known-answer' && rgba) deviation = knownAnswerDeviation(rgba);
      }
      const remote = probe
        ? await probe.hashes(
            ctx.env.global,
            own.map((variant) => variant.name),
            ctx.signal,
          )
        : null;
      return {
        variants: [...variants, ...own],
        knownAnswerDeviation: deviation,
        crossSiteDiffers: remote ? differs(own, remote) : null,
        crossSiteVariants: remote,
      };
    },
    async cleanup() {
      probe?.remove();
    },
  };
}

/** Default instance without the cross-site probe (it needs an operator-hosted page). */
export const canvas2dCollector: ParamCollector<Canvas2dRaw> = createCanvasCollector();
