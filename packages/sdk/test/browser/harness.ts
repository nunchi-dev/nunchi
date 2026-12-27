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
import type { CollectOutcome, RunReport, SignalId, Tier } from '../../src/index.js';
import { KNOWN_ENGINE_WARNINGS } from './engine-warnings.js';

export type SdkModule = typeof Sdk;

declare global {
  interface Window {
    /** The built SDK module, set by fixtures/harness.html. */
    __nunchiSdk?: SdkModule;
    /** Calls recorded by the prompt guard. */
    __nunchiGuard?: { readonly calls: GuardCall[] };
    /** Set by fixtures/collect.html when its collect() run settles. */
    __nunchiOutcome?: CollectOutcome;
    /** Set by fixtures/collect.html when the interaction-phase payload was sent. */
    __nunchiInteraction?: CollectOutcome;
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
  // Can ask for notifications; storage.push-endpoint (S4) must only read existing subscriptions.
  ['PushManager.prototype', 'subscribe'],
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

// Console messages the engines emit for what collectors do on purpose: one list for every track.
export { KNOWN_ENGINE_WARNINGS } from './engine-warnings.js';

/**
 * Test-only: Playwright's evaluate calls count as user gestures, so a page reports user activation
 * shortly after load and the SDK's interaction window opens before a test's first input. This
 * makes the page report what a real page load reports: no activation until the first trusted
 * input. Call it before the page is opened.
 */
export async function activateOnFirstInput(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let active = false;
    for (const type of ['pointerdown', 'keydown', 'touchend']) {
      addEventListener(
        type,
        (event) => {
          if (event.isTrusted) active = true;
        },
        { capture: true },
      );
    }
    const state = {
      get hasBeenActive() {
        return active;
      },
      get isActive() {
        return active;
      },
    };
    Object.defineProperty(Navigator.prototype, 'userActivation', {
      configurable: true,
      get: () => state,
    });
  });
}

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
    /** HTTP status the mock ingest answered (409 for a reused nonce). */
    readonly answered: number;
    readonly contentType: string | null;
    readonly contentEncoding: string | null;
    readonly payload: Record<string, unknown>;
  }>;
  /** SDK files fetched with `?probe=<sid>` (see test/browser/server.mjs). */
  readonly fetches: ReadonlyArray<{ readonly at: number; readonly path: string }>;
}

export interface Harness {
  readonly page: Page;
  /** Unique session id for this test; namespaces the mock server state. */
  readonly sid: string;
  /** Opens the harness page (or `path`) and waits until the SDK module is loaded. */
  open(path?: string): Promise<void>;
  /**
   * Opens fixtures/collect.html in `target` (default: the test page). It runs collect() on load
   * with this test's sid; `params` adds query options (tier, contexts=off, interaction,
   * planTimeout, autorun).
   */
  openCollect(params?: Record<string, string>, target?: Page): Promise<void>;
  /** Waits for collect() on `target` to settle; blob bytes are left out. */
  outcome(target?: Page): Promise<CollectOutcome>;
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
      async openCollect(params = {}, target = page) {
        // A loaded CI machine can take longer than the SDK's 1.5 s plan timeout; tests of the
        // fallback pass planTimeout explicitly.
        const query = new URLSearchParams({
          sid,
          planTimeout: '10000',
          contextTimeout: '10000',
          ...params,
        });
        await target.goto(`/fixtures/collect.html?${query}`);
      },
      async outcome(target = page) {
        await target.waitForFunction(() => window.__nunchiOutcome !== undefined, undefined, {
          timeout: 30_000,
        });
        return target.evaluate(() => {
          const outcome = window.__nunchiOutcome as CollectOutcome;
          if (!outcome.report) return outcome;
          const blobs = outcome.report.blobs.map((b) => ({ ...b, data: new Uint8Array() }));
          return { ...outcome, report: { ...outcome.report, blobs } };
        });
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
