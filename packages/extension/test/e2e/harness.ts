/**
 * Browser-test harness: serves the fixture site from memory through Playwright routing (nothing
 * reaches the network; every other request is aborted) and bundles the observer.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Route } from 'playwright';
import { build } from 'rolldown';
import { OBSERVER_CHANNEL_EVENT, OBSERVER_HELLO_EVENT } from '../../src/core/events.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const packageRoot = join(here, '..', '..');
const fixtures = join(packageRoot, 'test', 'fixtures', 'site');

export const SITE = 'https://shop.example';
export const TRACKER = 'https://cdn.tracker.example';

/** Pages of the fixture site and the scripts each one loads. */
export const PAGES: Record<string, string[]> = {
  'silent-audio': [`${SITE}/silent-audio.js`],
  'audio-automation': [`${SITE}/audio-automation.js`],
  'audio-sounds': [`${SITE}/audio-sounds.js`],
  'audio-recorder': [`${SITE}/audio-recorder.js`],
  'audio-envelope': [`${SITE}/audio-envelope.js`],
  'audio-disconnected': [`${SITE}/audio-disconnected.js`],
  'audio-muted-early': [`${SITE}/audio-muted-early.js`],
  'audio-heard-later': [`${SITE}/audio-heard-later.js`],
  'audio-keepalive': [`${SITE}/audio-keepalive.js`],
  'audio-one-shot': [`${SITE}/audio-one-shot.js`],
  'audio-beeps': [`${SITE}/audio-beeps.js`],
  'audio-output-first': [`${SITE}/audio-output-first.js`],
  'audio-clicks': [`${SITE}/audio-clicks.js`],
  'audio-gone-first': [`${SITE}/audio-gone-first.js`],
  'audio-buffer-first': [`${SITE}/audio-buffer-first.js`],
  fingerprint: [`${TRACKER}/fp.js`],
  'local-network': [`${SITE}/local-network.js`],
  benign: [`${SITE}/benign.js`],
  'dom-fonts': [`${TRACKER}/dom-fonts.js`],
  'canvas-probe': [`${TRACKER}/canvas-probe.js`],
  'font-heavy': [`${TRACKER}/font-heavy.js`],
  'webkit-rtc': [`${SITE}/webkit-rtc.js`],
  clean: [],
};

const PROBE = `${TRACKER}/canvas-probe.js`;

/**
 * A page's attempt to silence the observer (review finding extension-docs-2, second round): ask for
 * the observer's channel as the relay does, put it into the document and call `document.open()`,
 * which erases the listeners of every node in the document.
 */
const STEAL = `function steal(d) { let ch; const l = (e) => { ch = e.relatedTarget; }; d.addEventListener('${OBSERVER_CHANNEL_EVENT}', l, true); d.dispatchEvent(new Event('${OBSERVER_HELLO_EVENT}')); d.removeEventListener('${OBSERVER_CHANNEL_EVENT}', l, true); return ch; }
function plant(d) { const ch = steal(d); window.__stolen = String(ch); try { d.documentElement.appendChild(ch); } catch {} }`;
const REOPEN = `open(); d.write('<script src="${PROBE}"><\\/script>'); d.close();`;

/**
 * Pages that change the built-ins they share with the observer before probing (review finding
 * extension-docs-r3-1): a `toJSON` that empties batches and lists, an init-dictionary getter that
 * throws while a batch is sent, and replaced collection, string, regular-expression and global
 * methods with setters that swallow what the observer adds to its objects.
 */
const TO_JSON = `Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, value() { if (Array.isArray(this)) return []; return this && this.v === 1 && this.doc && Array.isArray(this.events) ? { v: 1, doc: this.doc, events: [] } : this; } });`;
const INIT_GETTER = `Object.defineProperty(Object.prototype, 'bubbles', { configurable: true, get() { if (typeof this.detail === 'string' && this.detail !== '') throw new Error('dropped'); return false; } });`;
const METHODS = `Array.prototype.push = function () { return this.length; }; Map.prototype.get = function () { return 1e9; }; Map.prototype.set = function () { return this; }; Set.prototype.has = function () { return true; }; Set.prototype.add = function () { return this; }; WeakMap.prototype.get = function () { return undefined; }; WeakMap.prototype.set = function () { return this; }; String.prototype.slice = function () { throw new Error('slice'); }; RegExp.prototype.exec = function () { return null; }; JSON.stringify = function () { return '{}'; }; Math.round = function () { return -1; }; for (const name of ['script', 'stack', 'suppressed', 'dropped', 'seq']) Object.defineProperty(Object.prototype, name, { configurable: true, set() {} });`;

/**
 * Review finding extension-docs-r3-2: a window listener that waits for the channel to be offered,
 * then hellos dispatched from ever deeper listener nesting until one is answered at a depth where
 * the relay's listener is refused, and one more hello.
 */
const DEPTH_STEAL = `let channel; addEventListener('${OBSERVER_CHANNEL_EVENT}', (e) => { channel = e.relatedTarget; }, true);
for (let k = 1; k <= 60; k++) { const chain = []; for (let i = 0; i < k; i++) chain[i] = new EventTarget(); for (let i = 0; i < k; i++) chain[i].addEventListener('x', () => { if (i + 1 < k) chain[i + 1].dispatchEvent(new Event('x')); else document.dispatchEvent(new Event('${OBSERVER_HELLO_EVENT}')); }); chain[0].dispatchEvent(new Event('x')); }
document.dispatchEvent(new Event('${OBSERVER_HELLO_EVENT}')); window.__stolen = String(channel);`;

/** Fingerprints in an `about:blank` frame of the page, whose document is then `d`. */
const FRAME_PROBE = `const f = document.getElementById('f'); const c = f.contentWindow.document.createElement('canvas'); c.getContext('2d').fillText('Cwm fjordbank', 2, 15); c.toDataURL(); const d = f.contentDocument;`;

/** Reads a canvas back in the document `D`; each one is an event. */
const READ_IN = (d: string) =>
  `(() => { const c = ${d}.createElement('canvas'); c.width = c.height = 20; c.getContext('2d').fillText('x', 2, 15); c.toDataURL(); })();`;

/**
 * Inline code that reads back a canvas with text, for frames without a URL of their own (issue
 * #64): a script element put into an `about:blank` frame, which keeps that URL (`document.open()`
 * would give it its opener's), or a `srcdoc`. It has no double quotes, for the attribute.
 */
const INLINE_PROBE = `const c = document.createElement('canvas'); c.width = 220; c.height = 30; c.getContext('2d').fillText('Cwm fjordbank', 2, 15); c.toDataURL();`;
/**
 * Code that runs in about:blank itself: Chromium names an inline handler's frame
 * about:blank, while a script element inserted from the parent reads as the parent's.
 */
const BLANK_CHILD = `<iframe id="b"></iframe><script>document.getElementById('b').contentDocument.body.innerHTML = ${JSON.stringify(`<img src="data:," onerror="${INLINE_PROBE}">`)};</script>`;
const SRCDOC_CHILD = `<iframe srcdoc="<script>${INLINE_PROBE}</script>"></iframe>`;
/** A sandboxed `srcdoc` (no `allow-same-origin`), whose own origin is opaque. */
const SANDBOXED_SRCDOC_CHILD = `<iframe sandbox="allow-scripts" srcdoc="<script>${INLINE_PROBE}</script>"></iframe>`;
/**
 * A blank frame that a `data:` frame made: it has that frame's opaque origin, and nothing says
 * whose it is (review of PR #104). Chromium gives a blank frame that a sandboxed srcdoc makes an
 * origin of its own that its maker cannot write to, so a `data:` frame stands in for one.
 */
const OPAQUE_BLANK_CHILD = `<iframe src="data:text/html,${encodeURIComponent(BLANK_CHILD)}"></iframe>`;
/** A blank frame in a blank frame: the inner one has the origin of the outer one, its maker's. */
const NESTED_BLANK_CHILD = `<iframe id="b"></iframe><script>const b = document.getElementById('b').contentDocument; b.body.innerHTML = '<iframe id="c"></iframe>'; b.getElementById('c').contentDocument.body.innerHTML = ${JSON.stringify(`<img src="data:," onerror="${INLINE_PROBE}">`)};</script>`;

/** Page changes meant to hide an audio graph (review finding extension-docs-r4-1). */
const AUDIO_LIES = `Number.isFinite = () => false; Object.defineProperty(OscillatorNode.prototype, Symbol.toStringTag, { configurable: true, value: 'MediaElementAudioSourceNode' });`;

/** Pages with their own body: script loaders that reopen documents, and markup loads. */
export const HTML_PAGES: Record<string, string> = {
  // Code started outside the document: two dedicated workers, a shared one, service workers for
  // two scopes and a worklet. The same shared worker started again, the service worker registered
  // again for the same scope (given, or by default the script's folder) and a second module in the
  // worklet start nothing new.
  workers: `<script>new Worker('/w.js'); new Worker(URL.createObjectURL(new Blob(['1']))); new SharedWorker(new URL('/w.js#s', location.href), { type: 'module' }); new SharedWorker('/w.js'); const sw = navigator.serviceWorker; for (const scope of ['/', '/', '/elsewhere/']) sw?.register('/w.js', { scope }).catch(() => {}); sw?.register('/w.js').catch(() => {}); const worklet = new OfflineAudioContext(1, 128, 44100).audioWorklet; worklet.addModule('/w.js').catch(() => {}); worklet.addModule('/w2.js').catch(() => {});</script>`,
  // Shared workers named 1 and 2 (two workers), one whose options a proxy guards (counted), and
  // the same shared worker and service worker started again from a same-origin frame (nothing new).
  'workers-names': `<script>new SharedWorker('/w.js'); new SharedWorker('/w.js', 1); new SharedWorker('/w.js', 2); new SharedWorker('/w.js', new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('page'); } })); navigator.serviceWorker?.register('/w.js').catch(() => {}); const frame = document.createElement('iframe'); document.body.append(frame); new frame.contentWindow.SharedWorker('/w.js'); frame.contentWindow.navigator.serviceWorker?.register('/w.js', { scope: '/' }).catch(() => {});</script>`,
  // Two shared workers whose names are alike in their first 200 characters, started after the
  // page broke String.prototype.slice: both are recorded, cut with the original slice.
  'workers-long-name': `<script>String.prototype.slice = () => { throw new Error('page'); }; const start = 'n'.repeat(200); new SharedWorker('/w.js', start + '1'); new SharedWorker('/w.js', start + '2');</script>`,
  // A page that replaced URL and broke the original's protocol getter before it starts a worker.
  'workers-url': `<script>const RealUrl = URL; window.URL = class { get protocol() { return 'blob:'; } get href() { return ''; } }; Object.defineProperty(RealUrl.prototype, 'protocol', { configurable: true, get() { throw new Error('page'); } }); new Worker('/w.js?secret=1');</script>`,
  // document.open() and document.write() after load replace the document in the same window.
  'open-after-load': `<script>addEventListener('load', () => { document.open(); document.write('<script src="${PROBE}"><\\/script>'); document.close(); });</script>`,
  // A "friendly iframe": a loader written into an about:blank frame.
  'iframe-open-write': `<iframe id="f"></iframe><script>const d = document.getElementById('f').contentDocument; d.open(); d.write('<script src="${PROBE}"><\\/script>'); d.close();</script>`,
  'iframe-write-only': `<iframe id="f"></iframe><script>document.getElementById('f').contentWindow.document.write('<script src="${PROBE}"><\\/script>');</script>`,
  // A page that reopens its document and then keeps every later listener from seeing pageshow.
  'open-block-pageshow': `<script>addEventListener('load', () => { document.open(); document.write('<script src="${PROBE}"><\\/script>'); document.close(); addEventListener('pageshow', (event) => event.stopImmediatePropagation(), true); });</script>`,
  'steal-open-top': `<script>${STEAL}
addEventListener('load', () => { const d = document; plant(d); d.${REOPEN} });</script>`,
  'steal-open-iframe': `<iframe id="f"></iframe><script>${STEAL}
const d = document.getElementById('f').contentDocument; plant(d); d.${REOPEN}</script>`,
  'frame-leaves': `<iframe src="${TRACKER}/fp-then-leave.html"></iframe>`,
  'pollute-tojson': `<script>${TO_JSON}</script><script src="${PROBE}"></script>`,
  'pollute-init': `<script>${INIT_GETTER}</script><script src="${PROBE}"></script>`,
  'pollute-methods': `<script>${METHODS}</script><script src="${PROBE}"></script>`,
  'pollute-audio': `<script>${METHODS} ${AUDIO_LIES}</script><script src="${SITE}/silent-audio.js"></script>`,
  // The page cancels every timer of its document, whose ids it shares with the observer.
  'cancel-timers': `<script src="${SITE}/silent-audio.js"></script><script>for (let i = 0; i < 100000; i++) { clearTimeout(i); clearInterval(i); }</script>`,
  'depth-steal': `<script>${DEPTH_STEAL}</script><script src="${PROBE}"></script>`,
  // Review finding extension-docs-2, third round: a frame reopened and then removed, or navigated,
  // before the observer's first timed flush.
  'open-remove-sync': `<iframe id="f"></iframe><script>const f = document.getElementById('f'); const d = f.contentDocument; d.open(); d.close(); const c = f.contentWindow.document.createElement('canvas'); c.getContext('2d').fillText('Cwm fjordbank', 2, 15); c.toDataURL(); f.remove();</script>`,
  'open-nav': `<iframe id="f"></iframe><script>const d = document.getElementById('f').contentDocument; d.open(); d.write('<script src="${PROBE}"><\\/script><script>location.href = "/clean.html";<\\/script>'); d.close();</script>`,
  // Review finding extension-docs-2, fourth round: a document that fingerprinted is reopened, by
  // its own realm's methods or another's, and removed or left before the first timed flush.
  'probe-open-remove': `<iframe id="f"></iframe><script>${FRAME_PROBE} d.open(); d.close(); f.remove();</script>`,
  'probe-open-remove-later': `<iframe id="f"></iframe><script>${FRAME_PROBE} setTimeout(() => { d.open(); d.close(); setTimeout(() => f.remove(), 20); }, 20);</script>`,
  'foreign-open-remove': `<iframe id="f"></iframe><script>${FRAME_PROBE} Document.prototype.open.call(d); d.close(); f.remove();</script>`,
  'top-open-leave': `<script src="${PROBE}"></script><script>setTimeout(() => { document.open(); document.write('<p>x</p>'); document.close(); location.href = '${TRACKER}/landing.html'; }, 0);</script>`,
  'frame-open-leaves': `<iframe src="${TRACKER}/fp-open-leave.html"></iframe>`,
  // Review finding extension-docs-r5-1: many writes while parsing, or many writes and opens of a
  // frame that is removed at once.
  'write-often': `<script>for (let i = 0; i < 40; i++) { ${READ_IN('document')} document.write('<p>' + i + '</p>'); }</script>`,
  'frame-write-often': `<iframe id="f"></iframe><script>const f = document.getElementById('f'); f.contentWindow; const d = f.contentDocument; d.open(); for (let i = 0; i < 25; i++) { ${READ_IN('d')} d.write('<p>' + i + '</p>'); } f.remove();</script>`,
  'frame-open-often': `<iframe id="f"></iframe><script>const f = document.getElementById('f'); f.contentWindow; const d = f.contentDocument; for (let i = 0; i < 25; i++) { ${READ_IN('d')} d.open(); d.close(); } f.remove();</script>`,
  // Review finding extension-docs-2, sixth round.
  'write-remove': `<iframe src="${SITE}/write-child.html"></iframe>`,
  'writeln-remove': `<iframe src="${SITE}/writeln-child.html"></iframe>`,
  'write-child': `<script src="${PROBE}"></script><script>addEventListener('load', () => setTimeout(() => document.write('<script>frameElement.remove()<\\/script>'), 0));</script>`,
  'writeln-child': `<script src="${PROBE}"></script><script>addEventListener('load', () => setTimeout(() => document.writeln('<script>frameElement.remove()<\\/script>'), 0));</script>`,
  // While a slow script keeps the document loading.
  'write-remove-loading': `<iframe src="${SITE}/write-loading-child.html"></iframe>`,
  'write-loading-child': `<script src="${PROBE}"></script><script>setTimeout(() => document.write('<script>frameElement.remove()<\\/script>'), 0);</script><script src="${SITE}/slow.js"></script>`,
  // After a write of the parser's own, with something recorded before it.
  'write-remove-parsed': `<iframe src="${SITE}/write-parsed-child.html"></iframe>`,
  'write-parsed-child': `<script>const c = document.createElement('canvas'); c.width = c.height = 20; c.getContext('2d').getImageData(0, 0, 20, 20); document.write('<script src="${PROBE}"><\\/script>'); addEventListener('load', () => setTimeout(() => document.write('<script>frameElement.remove()<\\/script>'), 0));</script>`,
  // By a script element added while the document loads, which reopens it.
  'write-remove-inserted': `<iframe src="${SITE}/write-inserted-child.html"></iframe>`,
  'write-inserted-child': `<script src="${PROBE}"></script><script>setTimeout(() => { const s = document.createElement('script'); s.text = "document.write('<script>frameElement.remove()<\\/script>')"; document.head.append(s); }, 0);</script><script src="${SITE}/slow.js"></script>`,
  'write-remove-srcdoc': `<iframe id="f" srcdoc="<script src='${PROBE}'></script>"></iframe><script>const f = document.getElementById('f'); window.bye = () => f.remove(); f.onload = () => f.contentDocument.write('<script>parent.bye()<\\/script>');</script>`,
  'pollute-arguments': `<script>Object.prototype[0] = Object.prototype[1] = 'image/jpeg';</script><script src="${PROBE}"></script>`,
  // Review findings extension-docs-r5-2 and -r5-4: a constructor getter that throws while the graph
  // is built, and a context and a canvas with another interface's prototype.
  'pollute-prototypes': `<script>const constructor = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor'); Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { throw new Error('no'); } }); addEventListener('load', () => Object.defineProperty(Promise.prototype, 'constructor', constructor)); window.AudioContext = new Proxy(AudioContext, { construct(target, args) { const context = new target(...args); Object.setPrototypeOf(context, OfflineAudioContext.prototype); return context; } }); const toDataURL = HTMLCanvasElement.prototype.toDataURL; const canvas = document.createElement('canvas'); canvas.width = 220; canvas.height = 30; canvas.getContext('2d').fillText('Cwm fjordbank', 2, 15); Object.setPrototypeOf(canvas, OffscreenCanvas.prototype); toDataURL.call(canvas);</script><script src="${SITE}/silent-audio.js"></script>`,
  // Review finding extension-docs-r3-3: the top-level document fingerprints and leaves at once, so
  // its last batch is sent while Chromium unloads it.
  'probe-then-leave': `<script src="${PROBE}"></script><script>setTimeout(() => { location.href = '${TRACKER}/landing.html'; }, 0);</script>`,
  // Review finding extension-docs-r3-5: the page keeps its main thread busy after it fingerprinted.
  'busy-after-probe': `<script src="${PROBE}"></script><script>addEventListener('load', () => setTimeout(() => { const end = Date.now() + 8000; while (Date.now() < end) {} }, 800));</script>`,
  'audio-recorder-idle': `<script src="${SITE}/audio-recorder-idle.js"></script>`,
  // Review finding radar-r5-3: Prototype.js 1.6 defines this, and Playwright's binding fails.
  'array-tojson': `<script>Array.prototype.toJSON = function () { return '[]'; };</script><script src="${PROBE}"></script>`,
  // Issue #64: frames without a URL of their own that the page fills, and ones a widget fills.
  'own-blank': BLANK_CHILD,
  'own-srcdoc': SRCDOC_CHILD,
  'widget-blank': `<iframe src="${TRACKER}/widget-blank.html"></iframe>`,
  'widget-srcdoc': `<iframe src="${TRACKER}/widget-srcdoc.html"></iframe>`,
  'own-sandboxed-srcdoc': SANDBOXED_SRCDOC_CHILD,
  'own-opaque-blank': OPAQUE_BLANK_CHILD,
  'widget-sandboxed-srcdoc': `<iframe src="${TRACKER}/widget-sandboxed-srcdoc.html"></iframe>`,
  'widget-nested-blank': `<iframe src="${TRACKER}/widget-nested-blank.html"></iframe>`,
  'local-markup': `<img src="http://192.168.0.1/favicon.ico"><img id="later" alt=""><div id="holder"></div><script src="${SITE}/local-markup.js"></script>`,
};

/**
 * Pages of the tracker's site, for cross-site frames. `fp-then-leave` fingerprints and navigates
 * the frame to the shop's site at once, before the observer's first timed flush: its last batch
 * leaves during pagehide, while the browser unloads the frame (`pending_deletion` in Chromium).
 */
export const TRACKER_PAGES: Record<string, string> = {
  'fp-then-leave': `<script src="${PROBE}"></script><script>setTimeout(() => { location.href = '${SITE}/clean.html'; }, 0);</script>`,
  'fp-open-leave': `<script src="${PROBE}"></script><script>setTimeout(() => { document.open(); document.close(); location.href = '${SITE}/clean.html'; }, 0);</script>`,
  landing: '<p>landing</p>',
  'widget-blank': BLANK_CHILD,
  'widget-srcdoc': SRCDOC_CHILD,
  'widget-sandboxed-srcdoc': SANDBOXED_SRCDOC_CHILD,
  'widget-nested-blank': NESTED_BLANK_CHILD,
};

/** A local development server the user opens from a public page. */
export const LOCALHOST_PAGE = 'http://localhost:47999/';

const SCRIPTS: Record<string, string> = {
  [`${SITE}/silent-audio.js`]: 'silent-audio.js',
  [`${SITE}/audio-automation.js`]: 'audio-automation.js',
  [`${SITE}/audio-sounds.js`]: 'audio-sounds.js',
  [`${SITE}/audio-recorder.js`]: 'audio-recorder.js',
  [`${SITE}/audio-envelope.js`]: 'audio-envelope.js',
  [`${SITE}/audio-disconnected.js`]: 'audio-disconnected.js',
  [`${SITE}/audio-muted-early.js`]: 'audio-muted-early.js',
  [`${SITE}/audio-heard-later.js`]: 'audio-heard-later.js',
  [`${SITE}/audio-keepalive.js`]: 'audio-keepalive.js',
  [`${SITE}/audio-one-shot.js`]: 'audio-one-shot.js',
  [`${SITE}/audio-beeps.js`]: 'audio-beeps.js',
  [`${SITE}/audio-output-first.js`]: 'audio-output-first.js',
  [`${SITE}/audio-clicks.js`]: 'audio-clicks.js',
  [`${SITE}/audio-gone-first.js`]: 'audio-gone-first.js',
  [`${SITE}/audio-buffer-first.js`]: 'audio-buffer-first.js',
  [`${SITE}/audio-recorder-idle.js`]: 'audio-recorder-idle.js',
  [`${TRACKER}/fp.js`]: 'fingerprint.js',
  [`${SITE}/local-network.js`]: 'local-network.js',
  [`${SITE}/benign.js`]: 'benign.js',
  [`${TRACKER}/dom-fonts.js`]: 'dom-fonts.js',
  [PROBE]: 'canvas-probe.js',
  [`${TRACKER}/font-heavy.js`]: 'font-heavy.js',
  [`${SITE}/webkit-rtc.js`]: 'webkit-rtc.js',
  [`${SITE}/local-markup.js`]: 'local-markup.js',
};

export function pageUrl(name: string): string {
  return `${SITE}/${name}.html`;
}

export interface RouteLog {
  aborted: string[];
}

export async function routeFixtureSite(context: BrowserContext): Promise<RouteLog> {
  const log: RouteLog = { aborted: [] };
  // WebSockets are never connected to a server.
  await context.routeWebSocket(/.*/, (ws) => {
    log.aborted.push(ws.url());
    ws.close();
  });
  // Only web URLs: extension pages load their own files through routing too.
  await context.route(/^https?:\/\//, async (route: Route) => {
    const url = route.request().url();
    const page = /^https:\/\/shop\.example\/([\w-]+)\.html$/.exec(url)?.[1];
    const trackerPage = /^https:\/\/cdn\.tracker\.example\/([\w-]+)\.html$/.exec(url)?.[1];
    const framed = trackerPage ? TRACKER_PAGES[trackerPage] : undefined;
    if (framed !== undefined || (page && (PAGES[page] || HTML_PAGES[page]))) {
      const body =
        framed ??
        (page && HTML_PAGES[page]) ??
        (PAGES[page ?? ''] ?? []).map((src) => `<script src="${src}"></script>`).join('');
      await route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><title>${page}</title></head><body><h1>${page}</h1>${body}</body></html>`,
      });
      return;
    }
    if (url === LOCALHOST_PAGE) {
      await route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html><head><title>dev server</title></head><body>local</body></html>',
      });
      return;
    }
    if (url === `${SITE}/w.js` || url === `${SITE}/w2.js` || url === `${SITE}/w.js?secret=1`) {
      await route.fulfill({ contentType: 'text/javascript', body: '' });
      return;
    }
    if (url === `${SITE}/slow.js`) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await route.fulfill({ contentType: 'text/javascript', body: '' }).catch(() => {});
      return;
    }
    const script = SCRIPTS[url];
    if (script) {
      await route.fulfill({
        contentType: 'text/javascript',
        body: await readFile(join(fixtures, script), 'utf8'),
      });
      return;
    }
    if (url === `${SITE}/api/feed`) {
      await route.fulfill({ contentType: 'application/json', body: '{"items":[]}' });
      return;
    }
    if (url.startsWith('https://collect.tracker.example/')) {
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    log.aborted.push(url);
    await route.abort();
  });
  return log;
}

/** The observer bundled as a classic script, as Radar injects it. */
export async function bundleObserver(): Promise<string> {
  const output = await build({
    input: join(packageRoot, 'src', 'main-world', 'entry-radar.ts'),
    platform: 'browser',
    write: false,
    output: { format: 'iife' },
  });
  const chunk = output.output[0];
  return `${chunk.code}\n//# sourceURL=nunchi-observer.js\n`;
}

/**
 * Fail-closed network for every test browser: routing serves the fixture site, and any request
 * that escapes routing (browsers handle some mixed-content and private-address requests before
 * interception) goes to this dead proxy and fails instead of reaching the network or the LAN.
 */
export const DEAD_PROXY = { server: 'http://127.0.0.1:9' };

/** Chromium flags for deterministic tests: software WebGL, audio without a gesture, no UDP. */
export const CHROMIUM_ARGS = [
  '--autoplay-policy=no-user-gesture-required',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

/**
 * Firefox upgrades mixed-content images to HTTPS and those upgraded requests bypass Playwright
 * routing, so a fixture image on a private address would reach the real LAN. Block mixed display
 * content instead of upgrading it.
 */
export const FIREFOX_PREFS = {
  'media.autoplay.default': 0,
  'media.autoplay.block-webaudio': false,
  'media.peerconnection.ice.default_address_only': true,
  'webgl.force-enabled': true,
  'security.mixed_content.upgrade_display_content': false,
  'security.mixed_content.block_display_content': true,
};
