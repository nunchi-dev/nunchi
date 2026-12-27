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

/** Raw value of render.canvas2d (catalog R1), version 3. */
export interface Canvas2dRaw {
  /** Library procedures first (FingerprintJS, ThumbmarkJS × 3, ClientJS), then W2's scenes. */
  readonly variants: readonly CanvasVariant[];
  /** Pixels of the known-answer scene that differ from the exact expected pattern. */
  readonly knownAnswerDeviation: number | null;
  /**
   * Version 3: one entry per variant that emitted a PNG, in the variants' order, with the SHA-256
   * of its critical chunks and the ancillary chunks left out. Firefox's canvas randomization adds
   * a `deBG` chunk that changes with the session and the site, so `pngSha256` does while the
   * pixels and the encoder's output do not. This field holds only the chunks' names; the PNG blob
   * still holds their bytes.
   */
  readonly pngCore: readonly PngCoreEntry[];
}

/**
 * Per-run timeout: twice the event-loop timeout, because a run also does heavy work of its own.
 * Cold font loading dominates it (fallback fonts for complex scripts take 0.1–0.5 s each in a
 * cold Firefox; the first text rendering in a Firefox worker alone ~1.5 s; WebKit on Linux with
 * software rendering over 3 s for the first run of all ten images), and each image waits for its
 * PNG and its blob hashes behind every other collector of the run. 5 s cut such runs in W1's
 * smoke run.
 */
export const CANVAS_TIMEOUT_MS = 2 * EVENT_LOOP_TIMEOUT_MS;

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

async function renderScene(
  ctx: CollectContext,
  scene: CanvasScene,
  cores: PngCores,
): Promise<{ variant: CanvasSceneVariant; rgba: Uint8Array | null }> {
  const base = { name: scene.name, width: scene.width, height: scene.height };
  try {
    const canvas = createCanvas(ctx.env.global, scene.width, scene.height);
    const context = canvas ? context2d(canvas) : null;
    if (!canvas || !context) throw new Error('2d context is not available');
    scene.draw(context);
    const bytes = await pngBytes(canvas);
    const png = await emitBlob(ctx, MEDIA_TYPE.png, bytes);
    await cores.add(png.sha256, bytes);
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

/**
 * Canvas 2D fingerprint (plan §4.4 R1). The library procedures give W9's adapters their exact
 * inputs; W2's scenes add emoji, CJK, complex scripts and blending. Two noise tests: the runner
 * renders twice (`repeat: 2`, per-call noise) and the known-answer scene checks exact pixels
 * (noise on simple scenes). Per-site seeded noise (Brave, Firefox) is keyed on the top-level site,
 * which every frame of a page shares, so no in-page test can reveal it; it shows only when the
 * analysis compares one browser's hashes across top-level sites. At most 16 distinct blobs per run
 * keep `blobRefs` within 32 over both runs.
 */
export const canvas2dCollector: ParamCollector<Canvas2dRaw> = {
  id: 'render.canvas2d',
  version: 3,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window', 'worker'],
  timeoutMs: CANVAS_TIMEOUT_MS,
  repeat: 2,
  params: CANVAS_PARAMS,
  supports: (env) => createCanvas(env.global, 1, 1) !== null,
  async collect(ctx) {
    // Drawing starts in a task of its own, not in the run's first one, where every collector
    // starts and the audio graphs begin rendering.
    await yieldOrAbort(ctx.signal);
    const cores = new PngCores();
    const variants: CanvasVariant[] = [...(await fpjsCanvas(ctx, cores))];
    // Every image waits for its PNG and hashes; once the run is aborted, no further image.
    for (let run = 0; run < THUMBMARK_CANVAS_RUNS; run++) {
      stopIfAborted(ctx.signal);
      variants.push(await thumbmarkCanvas(ctx, run));
    }
    stopIfAborted(ctx.signal);
    variants.push(await clientjsCanvas(ctx, cores));
    let deviation: number | null = null;
    for (const scene of CANVAS_SCENES) {
      stopIfAborted(ctx.signal);
      const { variant, rgba } = await renderScene(ctx, scene, cores);
      variants.push(variant);
      if (scene.name === 'known-answer' && rgba) deviation = knownAnswerDeviation(rgba);
    }
    return { variants, knownAnswerDeviation: deviation, pngCore: cores.entries(variants) };
  },
};
