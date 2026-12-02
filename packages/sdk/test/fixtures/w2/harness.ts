import { expect, type Page } from '@playwright/test';

/**
 * Shared helpers of the W2 browser tests. Everything inside `page.evaluate` runs in the browser and
 * imports the SDK build from /dist (served by server.mjs).
 */
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
export const PORT = Number(env?.W2_PORT ?? 47320);
export const ORIGIN = `http://localhost:${PORT}`;
/** Same server under another site (eTLD+1) for the cross-site canvas probe. */
export const CROSS_SITE_ORIGIN = `http://127.0.0.1:${PORT}`;
export const FIXTURE = `${ORIGIN}/test/fixtures/w2/page.html`;
/** A page that runs collectors from its own script on load (see autorun.js). */
export const AUTORUN = `${ORIGIN}/test/fixtures/w2/autorun.html`;
export const CANVAS_PROBE = `${CROSS_SITE_ORIGIN}/test/fixtures/w2/canvas-probe.html`;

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
  options: { readonly consentTier?: string; readonly canvasProbeUrl?: string } = {},
): Promise<DirectResult<T>[]> {
  return page.evaluate(
    async ({ ids, consentTier, canvasProbeUrl }) => {
      const url = '/dist/index.js';
      const sdk = await import(url);
      const collectors = [
        // Categories are optional: each W2 pull request adds its own.
        ...(sdk.renderCollectors ?? []),
        ...(sdk.audioCollectors ?? []),
        ...(sdk.audioDecodeCollector ? [sdk.audioDecodeCollector] : []),
        ...(sdk.mediaCollectors ?? []),
        ...(sdk.networkCollectors ?? []),
      ];
      if (canvasProbeUrl) {
        const index = collectors.findIndex((c) => c.id === 'render.canvas2d');
        collectors[index] = sdk.createCanvasCollector({ crossSiteProbeUrl: canvasProbeUrl });
      }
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
    {
      ids,
      consentTier: options.consentTier ?? 'T1',
      canvasProbeUrl: options.canvasProbeUrl ?? null,
    },
  ) as Promise<DirectResult<T>[]>;
}

/** Ids of every W2 collector the SDK build exports (window contexts). */
export async function w2CollectorIds(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const url = '/dist/index.js';
    const sdk = await import(url);
    const collectors: Array<{ id: string }> = [
      ...(sdk.renderCollectors ?? []),
      ...(sdk.audioCollectors ?? []),
      ...(sdk.audioDecodeCollector ? [sdk.audioDecodeCollector] : []),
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
): Promise<PageRunReport> {
  return page.evaluate(
    async ({ ids, consentTier, userActivation, grantedPermissions }) => {
      const url = '/dist/index.js';
      const sdk = await import(url);
      const collectors = [
        // Categories are optional: each W2 pull request adds its own.
        ...(sdk.renderCollectors ?? []),
        ...(sdk.audioCollectors ?? []),
        ...(sdk.audioDecodeCollector ? [sdk.audioDecodeCollector] : []),
        ...(sdk.mediaCollectors ?? []),
        ...(sdk.networkCollectors ?? []),
      ].filter((collector) => ids.includes(collector.id));
      const env = sdk.currentEnvironment();
      const report = await sdk.runCollectors(collectors, {
        env: userActivation === null ? env : { ...env, userActivation },
        context: 'window',
        consentTier,
        grantedPermissions,
      });
      return JSON.parse(JSON.stringify(report));
    },
    { ids, consentTier, userActivation: userActivation ?? null, grantedPermissions },
  );
}

/** Runs collectors in a module worker (OffscreenCanvas, WorkerNavigator). */
export async function runInWorker(page: Page, ids: readonly string[]): Promise<PageRunReport> {
  return page.evaluate(async (ids) => {
    const worker = new Worker('/test/fixtures/w2/worker.js', { type: 'module' });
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
export const KNOWN_WARNINGS: readonly RegExp[] = [
  // Chromium: ScriptProcessorNode deprecation, research tier (audio.live.fft) only.
  /ScriptProcessorNode is deprecated/i,
  // WebGPU unavailable (headless or blocklisted GPU): Chromium and Firefox say so when an adapter
  // is requested, and requesting one is the only way to find out.
  /No available adapters/i,
  /WebGPU is disabled by blocklist/i,
  // Firefox without a usable GL driver (headless Linux, blocklisted GPU) reports each failed WebGL
  // context creation; the collectors stop after the first failure.
  /Failed to create WebGL context/i,
];

/** Console entries that plan §7.5 does not allow: errors, and warnings outside `KNOWN_WARNINGS`. */
export function unexpectedConsole(entries: readonly ConsoleEntry[]): ConsoleEntry[] {
  return entries.filter(
    (entry) =>
      !KNOWN_WARNINGS.some((pattern) => entry.type === 'warning' && pattern.test(entry.text)),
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
  /** Lost (Chromium, WebKit) or shrunk to a 1×1 drawing buffer (Gecko, see webglContext.ts). */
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
      glReleased: (tracked.gl as WebGLRenderingContext[]).map(
        (context) =>
          context.isContextLost() ||
          (context.drawingBufferWidth <= 1 && context.drawingBufferHeight <= 1),
      ),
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
