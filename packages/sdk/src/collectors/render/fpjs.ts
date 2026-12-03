import { readProp } from '../../core/read.js';
import { isGecko, sleep } from '../_shared/util.js';

/**
 * Pieces of FingerprintJS 5.3.0 (MIT, Copyright (c) 2025 FingerprintJS, Inc) that render
 * collectors replicate so that W9's adapters can recompute FingerprintJS values from raw records
 * (docs/proposals/W9-contract.md §2). Raw records state every branch taken, so adapters never need
 * to repeat the detection.
 */

/** FingerprintJS `isChromium`, `isWebKit` and `isGecko` (src/utils/browser.ts). */
export interface FpjsEngine {
  readonly chromium: boolean;
  readonly webkit: boolean;
  readonly gecko: boolean;
}

const has = (target: unknown, key: string): boolean => {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return false;
  try {
    return key in target;
  } catch {
    return false;
  }
};

const countTruthy = (values: readonly boolean[]): number => values.filter(Boolean).length;

/**
 * The engine checks of FingerprintJS, counted the same way. Workers lack most of the globals they
 * test; there W2's own Gecko check decides and every other engine counts as Chromium, which is
 * what the checks are used for: skipping extensions that warn in the console.
 */
export function fpjsEngine(global: object): FpjsEngine {
  const navigator = readProp(global, 'navigator');
  const doc = readProp(global, 'document');
  if (doc === null || doc === undefined) {
    const gecko = isGecko(global);
    return { chromium: !gecko, webkit: false, gecko };
  }
  const vendor = readProp(navigator, 'vendor');
  const vendorText = typeof vendor === 'string' ? vendor : '';
  const style = readProp(readProp(doc, 'documentElement'), 'style');
  return {
    chromium:
      countTruthy([
        has(navigator, 'webkitPersistentStorage'),
        has(navigator, 'webkitTemporaryStorage'),
        vendorText.indexOf('Google') === 0,
        has(global, 'webkitResolveLocalFileSystemURL'),
        has(global, 'BatteryManager'),
        has(global, 'webkitMediaStream'),
        has(global, 'webkitSpeechGrammar'),
      ]) >= 5,
    webkit:
      countTruthy([
        has(global, 'ApplePayError'),
        has(global, 'CSSPrimitiveValue'),
        has(global, 'Counter'),
        vendorText.indexOf('Apple') === 0,
        has(global, 'RGBColor'),
        has(global, 'WebKitMediaKeys'),
      ]) >= 4,
    gecko:
      countTruthy([
        has(navigator, 'buildID'),
        has(style, 'MozAppearance'),
        has(global, 'onmozfullscreenchange'),
        has(global, 'mozInnerScreenX'),
        has(global, 'CSSMozDocumentRule'),
        has(global, 'CanvasCaptureMediaStream'),
      ]) >= 4,
  };
}

/** Polling interval of FingerprintJS `withIframe` (src/utils/dom.ts). */
const DOM_POLL_MS = 50;

/**
 * FingerprintJS `withIframe`: a hidden iframe that exists only while `action` runs. Unlike the
 * original it gives up when `signal` aborts, so a frame that never loads cannot hang a run, and
 * the frame is always removed.
 */
export async function withIframe<T>(
  global: object,
  signal: AbortSignal,
  action: (frame: HTMLIFrameElement, frameWindow: Window) => T | Promise<T>,
  initialHtml?: string,
): Promise<T> {
  const doc = readProp(global, 'document') as Document;
  while (!doc.body) {
    if (signal.aborted) throw new Error('aborted while waiting for document.body');
    await sleep(DOM_POLL_MS, signal);
  }
  const iframe = doc.createElement('iframe');
  try {
    await new Promise<void>((resolve, reject) => {
      let complete = false;
      const done = (error?: unknown) => {
        if (complete) return;
        complete = true;
        signal.removeEventListener('abort', onAbort);
        if (error === undefined) resolve();
        else reject(error);
      };
      const onAbort = () => done(new Error('aborted while loading the iframe'));
      signal.addEventListener('abort', onAbort);
      iframe.onload = () => done();
      iframe.onerror = (event) => done(event);
      const { style } = iframe;
      style.setProperty('display', 'block', 'important');
      style.position = 'absolute';
      style.top = '0';
      style.left = '0';
      style.visibility = 'hidden';
      if (initialHtml && 'srcdoc' in iframe) iframe.srcdoc = initialHtml;
      else iframe.src = 'about:blank';
      doc.body.appendChild(iframe);
      // Some WebKit builds never fire `load` (FingerprintJS issue 645): poll the ready state too.
      const checkReadyState = () => {
        if (complete) return;
        if (iframe.contentWindow?.document?.readyState === 'complete') done();
        else setTimeout(checkReadyState, 10);
      };
      checkReadyState();
    });
    while (!iframe.contentWindow?.document?.body) {
      if (signal.aborted) throw new Error('aborted while waiting for the iframe body');
      await sleep(DOM_POLL_MS, signal);
    }
    return await action(iframe, iframe.contentWindow);
  } finally {
    iframe.parentNode?.removeChild(iframe);
  }
}
