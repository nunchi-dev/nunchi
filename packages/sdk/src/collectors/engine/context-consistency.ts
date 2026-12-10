import { attempt, finiteOrNull } from '../../core/probe.js';
import { asBoolean, asString, readProp, stringArray } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

/**
 * Raw context snapshot (registry: engine.context-consistency, catalog J7). The SDK takes it in the
 * window, a dedicated worker, a shared worker, a service worker and a sandboxed iframe; the server
 * compares the records (a spoofer that patches only the window disagrees with its workers).
 */
export interface ContextSnapshotRaw {
  /** `Object.prototype.toString` of the global, e.g. "[object SharedWorkerGlobalScope]". */
  readonly globalScope: string;
  readonly userAgent: string | null;
  readonly appVersion: string | null;
  readonly platform: string | null;
  readonly language: string | null;
  readonly languages: string[] | null;
  readonly hardwareConcurrency: number | null;
  readonly deviceMemory: number | null;
  readonly webdriver: boolean | null;
  readonly uaBrands: string[] | null;
  readonly uaPlatform: string | null;
  readonly uaMobile: boolean | null;
  readonly timeZone: string | null;
  readonly locale: string | null;
  readonly timezoneOffset: number | null;
  /** WebGL strings from an OffscreenCanvas context, released right after reading. */
  readonly webgl: {
    readonly vendor: string | null;
    readonly renderer: string | null;
    readonly unmaskedVendor: string | null;
    readonly unmaskedRenderer: string | null;
  } | null;
  readonly webglError: SignalError | null;
}

const GL_VENDOR = 0x1f00;
const GL_RENDERER = 0x1f01;
const UNMASKED_VENDOR_WEBGL = 0x9245;
const UNMASKED_RENDERER_WEBGL = 0x9246;

function webglStrings(scope: object): ContextSnapshotRaw['webgl'] {
  const Offscreen = readProp(scope, 'OffscreenCanvas') as
    | (new (
        w: number,
        h: number,
      ) => OffscreenCanvas)
    | undefined;
  if (typeof Offscreen !== 'function') return null;
  const canvas = new Offscreen(1, 1);
  const gl = canvas.getContext('webgl') as WebGLRenderingContext | null;
  if (!gl) return null;
  try {
    const renderer = asString(gl.getParameter(GL_RENDERER));
    let unmaskedVendor: string | null = null;
    let unmaskedRenderer: string | null = null;
    // Only where RENDERER is masked: Firefox warns that WEBGL_debug_renderer_info is deprecated
    // and already reports the sanitised renderer in RENDERER.
    if (renderer === 'WebKit WebGL') {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      if (info) {
        unmaskedVendor = asString(gl.getParameter(UNMASKED_VENDOR_WEBGL));
        unmaskedRenderer = asString(gl.getParameter(UNMASKED_RENDERER_WEBGL));
      }
    }
    return {
      vendor: asString(gl.getParameter(GL_VENDOR)),
      renderer,
      unmaskedVendor,
      unmaskedRenderer,
    };
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

export const contextConsistencyCollector: Collector<ContextSnapshotRaw> = {
  id: 'engine.context-consistency',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'medium',
  contexts: ['window', 'worker', 'sharedworker', 'serviceworker', 'iframe'],
  timeoutMs: 1500,
  async collect({ env }) {
    const scope = env.global;
    const navigator = readProp(scope, 'navigator');
    const uaData = readProp(navigator, 'userAgentData');
    const brands = readProp(uaData, 'brands');
    const intl = readProp(scope, 'Intl') as typeof Intl | undefined;
    const resolved = attempt(() => intl?.DateTimeFormat().resolvedOptions());
    const webgl = attempt(() => webglStrings(scope));
    return {
      globalScope: Object.prototype.toString.call(scope),
      userAgent: asString(readProp(navigator, 'userAgent')),
      appVersion: asString(readProp(navigator, 'appVersion')),
      platform: asString(readProp(navigator, 'platform')),
      language: asString(readProp(navigator, 'language')),
      languages: stringArray(readProp(navigator, 'languages')),
      hardwareConcurrency: finiteOrNull(readProp(navigator, 'hardwareConcurrency')),
      deviceMemory: finiteOrNull(readProp(navigator, 'deviceMemory')),
      webdriver: asBoolean(readProp(navigator, 'webdriver')),
      uaBrands: Array.isArray(brands)
        ? brands.map((b) => `${asString(readProp(b, 'brand'))}/${asString(readProp(b, 'version'))}`)
        : null,
      uaPlatform: asString(readProp(uaData, 'platform')),
      uaMobile: asBoolean(readProp(uaData, 'mobile')),
      timeZone: resolved.ok ? asString(resolved.value?.timeZone) : null,
      locale: resolved.ok ? asString(resolved.value?.locale) : null,
      timezoneOffset: finiteOrNull(new Date().getTimezoneOffset()),
      webgl: webgl.ok ? webgl.value : null,
      webglError: webgl.ok ? null : webgl.error,
    };
  },
};
