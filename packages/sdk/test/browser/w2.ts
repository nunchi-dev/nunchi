import { expect, type Page } from '@playwright/test';
import { KNOWN_ENGINE_WARNINGS } from './harness.js';

/**
 * Helpers of the W2 browser tests, run by W1's Playwright config (`pnpm test:browser`). W1's test
 * server (test/browser/server.mjs) serves the SDK build at /sdk/ and these fixtures at
 * /fixtures/w2/; everything inside `page.evaluate` runs in the browser and imports /sdk/index.js.
 */
export const FIXTURE = '/fixtures/w2/page.html';
/** A page that runs collectors from its own script on load (see autorun.js). */
export const AUTORUN = '/fixtures/w2/autorun.html';

export const MEDIA_TYPES = [
  'image/png',
  'application/vnd.nunchi.rgba8',
  'application/vnd.nunchi.pcm-f32le',
  'application/vnd.nunchi.f32le',
];

export interface PageBlob {
  readonly sha256: string;
  readonly bytes: number;
  readonly mediaType: string;
  readonly base64: string;
}

export interface DirectResult<T = unknown> {
  readonly id: string;
  readonly raw: T;
  readonly error: { readonly name: string; readonly message: string } | null;
  readonly blobs: readonly PageBlob[];
}

export interface PageRunReport {
  readonly results: ReadonlyArray<{
    readonly id: string;
    readonly ok: boolean;
    readonly err: { readonly name: string; readonly message: string } | null;
    readonly ms: number;
    readonly raw?: unknown;
    readonly runs?: number;
    readonly stableAcrossRuns?: boolean | null;
    readonly timedOut?: boolean;
  }>;
  readonly skipped: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
}

/**
 * Calls each collector's `collect()` once with `attachBlob`, as the W1 runner provides it (the
 * promise resolves to the blob's lowercase hex SHA-256), and returns raw values plus every blob
 * (base64) for format checks. `cleanup()` always runs.
 */
export async function collectDirect<T = unknown>(
  page: Page,
  ids: readonly string[],
  options: { readonly consentTier?: string } = {},
): Promise<DirectResult<T>[]> {
  return page.evaluate(
    async ({ ids, consentTier }) => {
      const url = '/sdk/index.js';
      const sdk = await import(url);
      const collectors = [
        // Categories are optional: each W2 pull request adds its own.
        ...(sdk.renderCollectors ?? []),
        ...(sdk.audioCollectors ?? []),
        ...(sdk.mediaCollectors ?? []),
        ...(sdk.networkCollectors ?? []),
      ];
      const base64 = (data: Uint8Array) => {
        let binary = '';
        for (let i = 0; i < data.length; i += 0x8000) {
          binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
        }
        return btoa(binary);
      };
      const out = [];
      for (const id of ids) {
        const collector = collectors.find((c) => c.id === id);
        const blobs: unknown[] = [];
        // Bounded like the runner would bound it, so that a hang fails with its own message.
        const controller = new AbortController();
        const limit = Math.max(5000, collector.timeoutMs * 2);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(
              Object.assign(new Error(`${id} did not settle in ${limit} ms`), { name: 'Hang' }),
            );
          }, limit);
        });
        const ctx = {
          env: sdk.currentEnvironment(),
          context: 'window',
          consentTier,
          signal: controller.signal,
          // As the runner sets it: a collector that ends before its limit measures against it.
          deadline: performance.now() + collector.timeoutMs,
          attachBlob: async (blob: { mediaType: string; data: ArrayBuffer | ArrayBufferView }) => {
            const { data } = blob;
            const bytes = ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
              : new Uint8Array(data).slice();
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
            const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
            blobs.push({
              sha256,
              bytes: bytes.byteLength,
              mediaType: blob.mediaType,
              base64: base64(bytes),
            });
            return sha256;
          },
        };
        try {
          const raw = await Promise.race([collector.collect(ctx), deadline]);
          out.push({ id, raw, error: null, blobs });
        } catch (error) {
          const { name, message } = error as Error;
          out.push({ id, raw: null, error: { name, message }, blobs });
        } finally {
          clearTimeout(timer);
          await collector.cleanup?.();
        }
      }
      return out;
    },
    { ids, consentTier: options.consentTier ?? 'T1' },
  ) as Promise<DirectResult<T>[]>;
}

/** Ids of every W2 collector the SDK build exports (window contexts). */
export async function w2CollectorIds(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const url = '/sdk/index.js';
    const sdk = await import(url);
    const collectors: Array<{ id: string }> = [
      ...(sdk.renderCollectors ?? []),
      ...(sdk.audioCollectors ?? []),
      ...(sdk.mediaCollectors ?? []),
      ...(sdk.networkCollectors ?? []),
    ];
    return collectors.map((collector) => collector.id);
  });
}

/** Runs collectors through the core runner (repeats, timeouts, cleanup) in the page. */
export async function runInPage(
  page: Page,
  ids: readonly string[],
  consentTier = 'T1',
  userActivation?: boolean,
  grantedPermissions: readonly string[] = [],
  /** Run as `collectAfterConsent` does, from the consent click (`requires.consentCall`). */
  consentCall = false,
): Promise<PageRunReport> {
  return page.evaluate(
    async ({ ids, consentTier, userActivation, grantedPermissions, consentCall }) => {
      const url = '/sdk/index.js';
      const sdk = await import(url);
      const collectors = [
        // Categories are optional: each W2 pull request adds its own.
        ...(sdk.renderCollectors ?? []),
        ...(sdk.audioCollectors ?? []),
        ...(sdk.mediaCollectors ?? []),
        ...(sdk.networkCollectors ?? []),
      ].filter((collector) => ids.includes(collector.id));
      const env = sdk.currentEnvironment();
      const report = await sdk.runCollectors(collectors, {
        env: userActivation === null ? env : { ...env, userActivation },
        context: 'window',
        consentTier,
        grantedPermissions,
        consentCall,
      });
      return JSON.parse(JSON.stringify(report));
    },
    { ids, consentTier, userActivation: userActivation ?? null, grantedPermissions, consentCall },
  );
}

/** Runs collectors in a module worker (OffscreenCanvas, WorkerNavigator). */
export async function runInWorker(page: Page, ids: readonly string[]): Promise<PageRunReport> {
  return page.evaluate(async (ids) => {
    const worker = new Worker('/fixtures/w2/worker.js', { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = (event) => reject(new Error(event.message || 'worker failed'));
        worker.postMessage({ ids });
      });
    } finally {
      worker.terminate();
    }
  }, ids) as Promise<PageRunReport>;
}

/** Decodes a page blob and checks it against the evidence-bundle formats. */
export async function verifyBlob(blob: PageBlob): Promise<Uint8Array<ArrayBuffer>> {
  const binary = atob(blob.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  expect(bytes.byteLength).toBe(blob.bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  expect(Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')).toBe(blob.sha256);
  expect(MEDIA_TYPES).toContain(blob.mediaType);
  if (blob.mediaType === 'image/png') {
    expect(Array.from(bytes.subarray(0, 8))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
  }
  if (blob.mediaType.includes('f32le')) expect(bytes.byteLength % 4).toBe(0);
  return bytes;
}

export function blobFor(result: DirectResult, sha256: string | null | undefined): PageBlob {
  const blob = result.blobs.find((item) => item.sha256 === sha256);
  expect(blob, `blob ${sha256} of ${result.id}`).toBeDefined();
  return blob as PageBlob;
}

export interface ConsoleEntry {
  readonly type: string;
  readonly text: string;
}

/**
 * Console output that browsers emit for APIs a collector must call, documented in
 * docs/proposals/W2-contract.md. Anything else fails the side-effect tests.
 */
export const KNOWN_WARNINGS: readonly RegExp[] = [...KNOWN_ENGINE_WARNINGS];

/** Warnings of research-tier (T4) collectors only: allowed in runs at T4, not below. */
export const RESEARCH_WARNINGS: readonly RegExp[] = [
  // Chromium: ScriptProcessorNode deprecation (audio.live.fft).
  /ScriptProcessorNode is deprecated/i,
  // Chromium: render.gpu-timing (R9) times readPixels after each stalled draw.
  /GPU stall due to ReadPixels/i,
];

/**
 * Console entries that plan §7.5 does not allow: errors, and warnings outside `KNOWN_WARNINGS`
 * (and, for a run at T4, outside `RESEARCH_WARNINGS`).
 */
export function unexpectedConsole(
  entries: readonly ConsoleEntry[],
  options: { readonly research?: boolean } = {},
): ConsoleEntry[] {
  const known = options.research ? [...KNOWN_WARNINGS, ...RESEARCH_WARNINGS] : KNOWN_WARNINGS;
  return entries.filter(
    (entry) => !known.some((pattern) => entry.type === 'warning' && pattern.test(entry.text)),
  );
}

/** What autorun.js left on the page: the run it started on load, without any user gesture. */
export interface AutorunResult {
  /** `navigator.userActivation.hasBeenActive` before and after; `null` where the API is missing. */
  readonly activeBefore: boolean | null;
  readonly activeAfter: boolean | null;
  readonly report?: PageRunReport;
  /** `mode=construct`: the state of the context the page built; `null` without Web Audio. */
  readonly state?: string | null;
}

export async function autorunResult(page: Page): Promise<AutorunResult> {
  return page.evaluate(
    () => (window as unknown as { __w2autorun: Promise<unknown> }).__w2autorun,
  ) as Promise<AutorunResult>;
}

/** Collects console errors and warnings, and uncaught page errors (plan §7.5: none allowed). */
export function captureConsole(page: Page): ConsoleEntry[] {
  const entries: ConsoleEntry[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      entries.push({ type: message.type(), text: message.text() });
    }
  });
  page.on('pageerror', (error) => entries.push({ type: 'pageerror', text: error.message }));
  return entries;
}

/**
 * Wraps the AudioContext, RTCPeerConnection and WebGL constructors before any page script runs,
 * the "constructor wrapping" measurement of the Bluetooth multipoint regression (plan §2.5, §10.4).
 */
export async function instrumentSideEffects(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const scope = window as unknown as Record<string, unknown>;
    const audio: unknown[] = [];
    const gl: unknown[] = [];
    const peers: unknown[] = [];
    scope.__w2 = { audio, gl, peers };
    const track = (names: readonly string[], into: unknown[]) => {
      for (const name of names) {
        const original = scope[name];
        if (typeof original !== 'function') continue;
        scope[name] = new Proxy(original, {
          construct(target, args, newTarget) {
            const instance = Reflect.construct(target, args, newTarget) as object;
            into.push(instance);
            return instance;
          },
        });
      }
    };
    track(['AudioContext', 'webkitAudioContext'], audio);
    track(['RTCPeerConnection', 'webkitRTCPeerConnection'], peers);
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      kind: string,
      ...rest: unknown[]
    ) {
      const context = (getContext as (...args: unknown[]) => unknown).call(this, kind, ...rest);
      if (context && kind.includes('webgl')) gl.push(context);
      return context;
    } as typeof getContext;
  });
}

export interface SideEffectState {
  readonly audioStates: readonly string[];
  /** Every context was released with `WEBGL_lose_context` (see webglContext.ts). */
  readonly glReleased: readonly boolean[];
  readonly peerStates: readonly string[];
  readonly iframes: number;
  readonly bodyChildren: number;
}

export async function sideEffectState(page: Page): Promise<SideEffectState> {
  return page.evaluate(() => {
    const tracked = (window as unknown as { __w2: Record<string, unknown[]> }).__w2;
    return {
      audioStates: (tracked.audio as BaseAudioContext[]).map((context) => context.state),
      glReleased: (tracked.gl as WebGLRenderingContext[]).map((context) => context.isContextLost()),
      peerStates: (tracked.peers as RTCPeerConnection[]).map((peer) => peer.signalingState),
      iframes: document.querySelectorAll('iframe').length,
      bodyChildren: document.body.children.length,
    };
  });
}

export interface Apis {
  readonly AudioContext: boolean;
  readonly OfflineAudioContext: boolean;
  readonly RTCPeerConnection: boolean;
  readonly mediaCapabilities: boolean;
  readonly OffscreenCanvas: boolean;
}

/**
 * Which optional APIs this engine build exposes. Playwright's Windows WebKit (WinCairo) ships
 * without Web Audio, WebRTC, MSE, EME, WebCodecs and OffscreenCanvas; collectors must then report
 * `unsupported` instead of failing.
 */
export async function availableApis(page: Page): Promise<Apis> {
  return page.evaluate(() => {
    const scope = window as unknown as Record<string, unknown>;
    const has = (...names: string[]) => names.some((name) => typeof scope[name] === 'function');
    return {
      AudioContext: has('AudioContext', 'webkitAudioContext'),
      OfflineAudioContext: has('OfflineAudioContext', 'webkitOfflineAudioContext'),
      RTCPeerConnection: has('RTCPeerConnection', 'webkitRTCPeerConnection'),
      mediaCapabilities: typeof navigator.mediaCapabilities === 'object',
      OffscreenCanvas: has('OffscreenCanvas'),
    };
  });
}
