import { readProp } from '../../core/read.js';
import { sha256Hex } from '../_shared/sha256.js';
import { within } from '../_shared/util.js';
import { CANVAS_SCENES, type CanvasScene } from './canvasScenes.js';
import { context2d, createCanvas, pngBytes, rgbaBytes } from './canvasSurface.js';

/**
 * Cross-site canvas comparison (plan §4.4 R1, third noise test). The same scenes are rendered in a
 * hidden iframe served from a different site (eTLD+1). Brave and Firefox seed their canvas noise
 * per site, so identical scenes that differ only across sites reveal per-site noise that two
 * renders on one page cannot detect.
 */
export const CANVAS_PROBE_REQUEST = 'nunchi:canvas-probe';
export const CANVAS_PROBE_RESULT = 'nunchi:canvas-probe-result';

export interface SceneHashes {
  readonly name: string;
  readonly pngSha256: string | null;
  readonly rgbaSha256: string | null;
}

/** Renders scenes and returns content addresses only (no blobs leave the probe frame). */
export async function sceneHashes(
  global: object,
  scenes: readonly CanvasScene[],
): Promise<SceneHashes[]> {
  const out: SceneHashes[] = [];
  for (const scene of scenes) {
    let pngSha256: string | null = null;
    let rgbaSha256: string | null = null;
    try {
      const canvas = createCanvas(global, scene.width, scene.height);
      const context = canvas ? context2d(canvas) : null;
      if (canvas && context) {
        scene.draw(context);
        pngSha256 = await sha256Hex(await pngBytes(canvas));
        rgbaSha256 = await sha256Hex(rgbaBytes(context, scene.width, scene.height));
      }
    } catch {
      // A failed scene stays null on both sides of the comparison.
    }
    out.push({ name: scene.name, pngSha256, rgbaSha256 });
  }
  return out;
}

/**
 * Installs the probe handler on a page that is served from another site than the pages running the
 * SDK. It answers render requests from any embedding page with scene hashes, addressed to the
 * requester's origin only. Returns a function that uninstalls the handler.
 */
export function installCanvasProbe(global: Window = window): () => void {
  const onMessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (readProp(data, 'type') !== CANVAS_PROBE_REQUEST) return;
    const id = readProp(data, 'id');
    const names = readProp(data, 'scenes');
    if (typeof id !== 'string' || !Array.isArray(names)) return;
    const scenes = CANVAS_SCENES.filter((scene) => names.includes(scene.name));
    void sceneHashes(global, scenes).then((variants) => {
      (event.source as WindowProxy | null)?.postMessage(
        { type: CANVAS_PROBE_RESULT, id, variants },
        { targetOrigin: event.origin },
      );
    });
  };
  global.addEventListener('message', onMessage);
  return () => global.removeEventListener('message', onMessage);
}

function asHashes(value: unknown): SceneHashes[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((item) => {
    const png = readProp(item, 'pngSha256');
    const rgba = readProp(item, 'rgbaSha256');
    const name = readProp(item, 'name');
    return {
      name: typeof name === 'string' ? name : '',
      pngSha256: typeof png === 'string' ? png : null,
      rgbaSha256: typeof rgba === 'string' ? rgba : null,
    };
  });
}

/** Parent side: one hidden iframe per collector instance, reused across runs, removed in cleanup. */
export class CrossSiteCanvasProbe {
  readonly #url: string;
  readonly #timeoutMs: number;
  #frame: HTMLIFrameElement | null = null;
  #loaded: Promise<boolean> | null = null;

  constructor(url: string, timeoutMs: number) {
    this.#url = url;
    this.#timeoutMs = timeoutMs;
  }

  /** Scene hashes rendered by the cross-site frame, or `null` when it did not answer in time. */
  async hashes(
    global: object,
    names: readonly string[],
    signal: AbortSignal,
  ): Promise<SceneHashes[] | null> {
    const doc = readProp(global, 'document') as Document | undefined;
    if (!doc?.body) return null;
    const origin = new URL(this.#url, doc.baseURI).origin;
    const frame = this.#ensureFrame(doc);
    const loaded = await within(
      this.#loaded ?? Promise.resolve(false),
      this.#timeoutMs,
      false,
      signal,
    );
    const target = frame.contentWindow;
    if (!loaded || !target) return null;

    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    let onMessage: (event: MessageEvent) => void = () => undefined;
    const answer = new Promise<SceneHashes[] | null>((resolve) => {
      onMessage = (event) => {
        if (event.source !== target || event.origin !== origin) return;
        if (readProp(event.data, 'type') !== CANVAS_PROBE_RESULT) return;
        if (readProp(event.data, 'id') !== id) return;
        resolve(asHashes(readProp(event.data, 'variants')));
      };
      (global as Window).addEventListener('message', onMessage);
    });
    try {
      target.postMessage({ type: CANVAS_PROBE_REQUEST, id, scenes: names }, origin);
      return await within(answer, this.#timeoutMs, null, signal);
    } finally {
      (global as Window).removeEventListener('message', onMessage);
    }
  }

  remove(): void {
    this.#frame?.remove();
    this.#frame = null;
    this.#loaded = null;
  }

  #ensureFrame(doc: Document): HTMLIFrameElement {
    if (this.#frame) return this.#frame;
    const frame = doc.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.referrerPolicy = 'no-referrer';
    frame.style.cssText =
      'position:absolute;left:-10000px;top:0;width:1px;height:1px;border:0;visibility:hidden';
    this.#loaded = new Promise((resolve) => {
      frame.addEventListener('load', () => resolve(true), { once: true });
      frame.addEventListener('error', () => resolve(false), { once: true });
    });
    frame.src = this.#url;
    doc.body.appendChild(frame);
    this.#frame = frame;
    return frame;
  }
}
