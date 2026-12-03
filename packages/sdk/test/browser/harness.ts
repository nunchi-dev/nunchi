// Shared Playwright harness for the SDK browser tests (W1 and W2 use it alike).
//
// - Every test gets a unique `sid`, so mock-server state never leaks between tests or browsers.
// - A guard init script counts calls to APIs that can show a permission prompt, a dialog or a
//   popup (plan §7.5). The wrappers are honest: they are not disguised as native functions, so
//   tamper detection (J8) sees them. Disable the guard with `test.use({ guard: false })`.
// - Console errors and warnings, page errors and every request URL are recorded; `expectClean()`
//   asserts the side-effect checklist: no prompts, no console noise, no foreign requests.
import { test as base, expect, type Page } from '@playwright/test';
import type * as Sdk from '../../src/index.js';
import type { RunReport, SignalId, Tier } from '../../src/index.js';

export type SdkModule = typeof Sdk;

declare global {
  interface Window {
    /** The built SDK module, set by fixtures/harness.html. */
    __nunchiSdk?: SdkModule;
    /** Calls recorded by the prompt guard. */
    __nunchiGuard?: { readonly calls: GuardCall[] };
  }
}

export interface GuardCall {
  readonly api: string;
  readonly at: number;
}

/**
 * APIs that can show a permission prompt, a chooser, a dialog or a popup, as
 * `[owner path, method]`. T1 and T2 collectors must never call them.
 */
export const PROMPT_APIS: ReadonlyArray<readonly [string, string]> = [
  ['Geolocation.prototype', 'getCurrentPosition'],
  ['Geolocation.prototype', 'watchPosition'],
  ['Notification', 'requestPermission'],
  ['MediaDevices.prototype', 'getUserMedia'],
  ['MediaDevices.prototype', 'getDisplayMedia'],
  ['MediaDevices.prototype', 'selectAudioOutput'],
  ['DeviceMotionEvent', 'requestPermission'],
  ['DeviceOrientationEvent', 'requestPermission'],
  ['Navigator.prototype', 'requestMIDIAccess'],
  // DRM prompts: Brave's Widevine opt-in, Firefox for Android's "allow DRM content" (M3, T3).
  ['Navigator.prototype', 'requestMediaKeySystemAccess'],
  ['Navigator.prototype', 'share'],
  ['window', 'getScreenDetails'],
  ['window', 'queryLocalFonts'],
  ['window', 'showOpenFilePicker'],
  ['window', 'showSaveFilePicker'],
  ['window', 'showDirectoryPicker'],
  ['window', 'open'],
  ['window', 'alert'],
  ['window', 'confirm'],
  ['window', 'prompt'],
  ['window', 'print'],
  ['USB.prototype', 'requestDevice'],
  ['HID.prototype', 'requestDevice'],
  ['Serial.prototype', 'requestPort'],
  ['Bluetooth.prototype', 'requestDevice'],
  ['StorageManager.prototype', 'persist'],
  ['Document.prototype', 'requestStorageAccess'],
  ['Document.prototype', 'requestStorageAccessFor'],
  ['Clipboard.prototype', 'read'],
  ['Clipboard.prototype', 'readText'],
  ['CredentialsContainer.prototype', 'get'],
  ['CredentialsContainer.prototype', 'create'],
  ['PaymentRequest.prototype', 'show'],
  ['Element.prototype', 'requestFullscreen'],
  ['Element.prototype', 'requestPointerLock'],
  ['XRSystem.prototype', 'requestSession'],
  ['EyeDropper.prototype', 'open'],
  ['IdleDetector', 'requestPermission'],
];

/** Runs in every frame before page scripts (page.addInitScript). Must be self-contained. */
function installGuard(apis: ReadonlyArray<readonly [string, string]>): void {
  const calls: Array<{ api: string; at: number }> = [];
  Object.defineProperty(window, '__nunchiGuard', { value: { calls }, configurable: false });
  for (const [ownerPath, method] of apis) {
    let owner: unknown = window;
    for (const part of ownerPath.split('.')) {
      if (part === 'window') continue;
      owner =
        owner !== null && owner !== undefined
          ? (owner as Record<string, unknown>)[part]
          : undefined;
    }
    if (owner === null || owner === undefined) continue;
    const target = owner as Record<string, unknown>;
    let original: unknown;
    try {
      original = target[method];
    } catch {
      continue;
    }
    if (typeof original !== 'function') continue;
    const api = `${ownerPath}.${method}`;
    const fn = original as (...args: unknown[]) => unknown;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      calls.push({ api, at: performance.now() });
      return fn.apply(this, args);
    };
    try {
      Object.defineProperty(target, method, { value: wrapped, configurable: true, writable: true });
    } catch {
      // Non-configurable on this engine: the call cannot be observed, leave it alone.
    }
  }
}

/**
 * Console messages the engine itself emits for standard API use, not caused by misuse; the same
 * list as W1's runtime branch (nunchi-dev/nunchi#31), plus the engine messages of W2's registered
 * collectors that docs/proposals/W2-contract.md §3 lists.
 */
export const KNOWN_ENGINE_WARNINGS: readonly RegExp[] = [
  /The execution of microtasks on this page was reordered to avoid unsafe execution/,
  // Firefox reports every deliberate WEBGL_lose_context release, which plan §7.5 requires.
  /WebGL context was lost\./,
  // Firefox flags every devicemotion and deviceorientation listener as deprecated;
  // hw.motion-sensors (T2, after interaction, touch-capable devices only) needs them.
  /Use of the (motion|orientation) sensor is deprecated\./,
  // W2, render.webgpu: WebGPU unavailable (headless, no or blocklisted GPU); requesting an adapter
  // is the only way to find out.
  /No available adapters\./,
  /WebGPU is disabled by blocklist/,
  // W2, render.webgl-*: Firefox without a usable GL driver reports each failed context creation.
  /Failed to create WebGL context/,
  // W2, render.fonts: Firefox reports each installed font its font-visibility protection hides;
  // the library font lists must be probed in full (review sdk-render-1).
  /Request for font ".*" blocked at visibility level/,
];

export interface RunInPageOptions {
  readonly ids?: readonly SignalId[];
  readonly consentTier?: Tier;
  readonly grantedPermissions?: readonly string[];
}

export interface CapturedRequests {
  readonly plans: ReadonlyArray<{ readonly at: number; readonly body: Record<string, unknown> }>;
  readonly collects: ReadonlyArray<{
    readonly at: number;
    readonly transport: string;
    readonly gzip: boolean;
    readonly bytes: number;
    readonly duplicate: boolean;
    readonly contentType: string | null;
    readonly contentEncoding: string | null;
    readonly payload: Record<string, unknown>;
  }>;
}

export interface Harness {
  readonly page: Page;
  /** Unique session id for this test; namespaces the mock server state. */
  readonly sid: string;
  /** Opens the harness page (or `path`) and waits until the SDK module is loaded. */
  open(path?: string): Promise<void>;
  /** Runs collectors in the page's window context with `runCollectors`. */
  run(options?: RunInPageOptions): Promise<RunReport>;
  /** Mock-server configuration for this test's sid (plan behaviour, collect delay, …). */
  configure(config: Record<string, unknown>): Promise<void>;
  /** Plan and collect requests the mock server received for this sid. */
  captured(): Promise<CapturedRequests>;
  /** Prompt-capable API calls recorded by the guard in the main frame. */
  promptCalls(): Promise<GuardCall[]>;
  readonly consoleProblems: string[];
  readonly pageErrors: string[];
  readonly requests: string[];
  /** Asserts the side-effect checklist (plan §7.5) for everything recorded so far. */
  expectClean(options?: { readonly allowConsole?: readonly RegExp[] }): Promise<void>;
}

export const test = base.extend<{ guard: boolean; harness: Harness }>({
  guard: [true, { option: true }],
  harness: async ({ page, baseURL, guard }, use, testInfo) => {
    const origin = new URL(baseURL ?? 'http://localhost:4317').origin;
    const sid = `s_${testInfo.project.name}_${testInfo.testId}_${Date.now().toString(36)}`
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .slice(0, 120);
    const consoleProblems: string[] = [];
    const pageErrors: string[] = [];
    const requests: string[] = [];
    if (guard) await page.addInitScript(installGuard, PROMPT_APIS);
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') {
        consoleProblems.push(`${message.type()}: ${message.text()}`);
      }
    });
    page.on('pageerror', (error) => pageErrors.push(`${error.name}: ${error.message}`));
    page.context().on('request', (request) => requests.push(request.url()));

    const harness: Harness = {
      page,
      sid,
      consoleProblems,
      pageErrors,
      requests,
      async open(path = '/harness.html') {
        await page.goto(path);
        await page.waitForFunction(() => window.__nunchiSdk !== undefined);
      },
      run(options = {}) {
        return page.evaluate(async (opts) => {
          const sdk = window.__nunchiSdk;
          if (!sdk) throw new Error('SDK not loaded: call harness.open() first');
          const selected = opts.ids
            ? sdk.collectors.filter((c) => opts.ids?.includes(c.id))
            : sdk.collectors;
          return sdk.runCollectors(selected, {
            env: sdk.currentEnvironment(),
            context: 'window',
            consentTier: opts.consentTier ?? 'T1',
            grantedPermissions: opts.grantedPermissions ?? [],
          });
        }, options);
      },
      async configure(config) {
        const response = await page.request.post(`${origin}/__test/config`, {
          data: { sid, config },
        });
        expect(response.ok()).toBe(true);
      },
      async captured() {
        const response = await page.request.get(
          `${origin}/__test/requests?sid=${encodeURIComponent(sid)}`,
        );
        return (await response.json()) as CapturedRequests;
      },
      async promptCalls() {
        return page.evaluate(() => [...(window.__nunchiGuard?.calls ?? [])]);
      },
      async expectClean(options = {}) {
        if (guard) expect(await harness.promptCalls(), 'prompt-capable API calls').toEqual([]);
        const allowed = [...KNOWN_ENGINE_WARNINGS, ...(options.allowConsole ?? [])];
        const noise = consoleProblems.filter((line) => !allowed.some((re) => re.test(line)));
        expect(noise, 'console errors and warnings').toEqual([]);
        expect(pageErrors, 'uncaught page errors').toEqual([]);
        const foreign = requests.filter((url) => {
          if (url.startsWith('blob:') || url.startsWith('data:') || url === 'about:blank') {
            return false;
          }
          return new URL(url).origin !== origin;
        });
        expect(foreign, 'requests outside the test origin').toEqual([]);
      },
    };
    await use(harness);
  },
});

export { expect };
