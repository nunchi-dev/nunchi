/**
 * The built extension (dist/chrome) loaded into Chromium: badge, notification, popup in English
 * and Korean, and no network use of its own. Run `pnpm build` first.
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, chromium, type Page, type Worker } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHROMIUM_ARGS,
  DEAD_PROXY,
  LOCALHOST_PAGE,
  packageRoot,
  pageUrl,
  routeFixtureSite,
  SITE,
  TRACKER,
} from './harness.ts';

const dist = join(packageRoot, 'dist', 'chrome');

interface Loaded {
  context: BrowserContext;
  worker: Worker;
  id: string;
  profile: string;
  requests: string[];
}

async function launch(lang: string, options: { bfcache?: boolean } = {}): Promise<Loaded> {
  await stat(join(dist, 'manifest.json')).catch(() => {
    throw new Error('dist/chrome is missing: run `pnpm build` in packages/extension first');
  });
  const profile = await mkdtemp(join(tmpdir(), 'nunchi-ext-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    proxy: DEAD_PROXY,
    // Playwright turns the back/forward cache off by default.
    ...(options.bfcache ? { ignoreDefaultArgs: ['--disable-back-forward-cache'] } : {}),
    args: [
      ...CHROMIUM_ARGS,
      `--lang=${lang}`,
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
    ],
  });
  const requests: string[] = [];
  context.on('request', (request) => requests.push(request.url()));
  await routeFixtureSite(context);
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const id = new URL(worker.url()).host;
  return { context, worker, id, profile, requests };
}

async function close(loaded: Loaded | undefined): Promise<void> {
  if (!loaded) return;
  await loaded.context.close();
  await rm(loaded.profile, { recursive: true, force: true });
}

interface Targets {
  targetInfos: { targetId: string; type: string; url: string }[];
}

/**
 * Stops the extension's service worker, as the browser does after about 30 s without events, so
 * everything it held in memory is lost. The next event starts a new one, which Playwright does
 * not report; tests then read the extension's state through one of its pages (`extensionPage`).
 */
async function stopWorker(loaded: Loaded, page: Page): Promise<void> {
  const session = await loaded.context.newCDPSession(page);
  const workers = async () =>
    ((await session.send('Target.getTargets')) as Targets).targetInfos
      .filter(
        (t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${loaded.id}/`),
      )
      .map((t) => t.targetId);
  const running = await workers();
  expect(running.length).toBeGreaterThan(0);
  // Another event can start a new worker at once, under the same target and debugging session, so
  // the worker itself tells: a new one lacks this mark, and a closed one cannot answer.
  type Marked = { __stopMark?: number };
  const mark = Math.random();
  await loaded.worker.evaluate((m) => {
    (globalThis as unknown as Marked).__stopMark = m;
  }, mark);
  const markNow = () =>
    Promise.race([
      loaded.worker
        .evaluate(() => (globalThis as unknown as Marked).__stopMark ?? 'new worker')
        .catch(() => 'closed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('no answer'), 1000)),
    ]);
  for (const targetId of running) await session.send('Target.closeTarget', { targetId });
  let seen: unknown = mark;
  for (let attempt = 0; attempt < 50 && seen === mark; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    seen = await markNow();
  }
  expect(seen, 'the worker kept running').not.toBe(mark);
  await session.detach();
}

/**
 * Waits until the page came back from the back/forward cache (its second `pageshow`). Evaluated
 * afresh each time: `waitForFunction` started right after the navigation can wait on the document
 * context from before it and never return.
 */
async function waitForRestore(page: Page): Promise<void> {
  expect(await shownTimes(page, 100), 'pageshow events of the restored page').toBe(2);
}

/** Why the browser does not use its back/forward cache for this page, from now on. */
async function cacheMisses(loaded: Loaded, page: Page): Promise<() => string[]> {
  const reasons: string[] = [];
  const session = await loaded.context.newCDPSession(page);
  session.on('Page.backForwardCacheNotUsed', (event) => {
    const { notRestoredExplanations } = event as unknown as {
      notRestoredExplanations: { reason: string }[];
    };
    for (const explanation of notRestoredExplanations) reasons.push(explanation.reason);
  });
  await session.send('Page.enable');
  return () => reasons;
}

/** How often the page was shown, once it was shown twice or `attempts` ran out (150 ms each). */
async function shownTimes(page: Page, attempts: number): Promise<number> {
  let shown = 0;
  for (let attempt = 0; attempt < attempts && shown < 2; attempt++) {
    shown = await page
      .evaluate(() => (window as unknown as { __persisted?: boolean[] }).__persisted?.length ?? 0)
      .catch(() => 0);
    if (shown < 2) await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return shown;
}

/** A page of the extension, which has the same `chrome` APIs as its service worker. */
async function extensionPage(loaded: Loaded): Promise<Page> {
  const page = await loaded.context.newPage();
  await page.goto(`chrome-extension://${loaded.id}/options.html`);
  return page;
}

/** Where the tests read the extension's state: its service worker, or one of its pages. */
type Extension = Pick<Worker, 'evaluate'>;

async function tabIdOf(worker: Extension, url: string): Promise<number> {
  return worker.evaluate(async (target) => {
    const tabs = await chrome.tabs.query({ url: target });
    return tabs[0]?.id ?? -1;
  }, url);
}

/** The page state the background stored for a tab, once it has the expected shape. */
async function storedState(
  worker: Extension,
  tabId: number,
  ready: (state: StoredState | undefined) => boolean,
): Promise<StoredState | undefined> {
  let state: StoredState | undefined;
  for (let attempt = 0; attempt < 40; attempt++) {
    state = (await worker.evaluate(async (id) => {
      const key = `page:${id}`;
      return (await chrome.storage.session.get(key))[key];
    }, tabId)) as StoredState | undefined;
    if (ready(state)) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return state;
}

/** The kept pages the background stored for a tab, once they have the expected shape. */
async function storedPrevious(
  worker: Extension,
  tabId: number,
  ready: (pages: StoredState[]) => boolean,
): Promise<StoredState[]> {
  let pages: StoredState[] = [];
  for (let attempt = 0; attempt < 40; attempt++) {
    pages =
      ((await worker.evaluate(async (id) => {
        const key = `previous:${id}`;
        return (await chrome.storage.session.get(key))[key];
      }, tabId)) as StoredState[] | undefined) ?? [];
    if (ready(pages)) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return pages;
}

/**
 * The silent graph is first reported as an analysed oscillator and confirmed as a hidden context
 * by the observer's snapshot one second after it was connected.
 */
async function waitForHiddenAudio(worker: Extension, tabId: number): Promise<void> {
  const state = await storedState(worker, tabId, (s) =>
    (s?.findings ?? []).some((f) => f.id === 'audio.hidden-context'),
  );
  expect(state?.findings.map((f) => f.id)).toContain('audio.hidden-context');
}

interface StoredState {
  url: string;
  findings: {
    id: string;
    facts: Record<string, unknown>;
    scripts: { url: string; origin?: string; sandboxed?: true; inline: boolean }[];
  }[];
  events: { kind: string; api: string; data: Record<string, unknown> }[];
  dropped: number;
}

async function waitForBadge(worker: Extension, tabId: number, expected: string): Promise<string> {
  let text = '';
  for (let attempt = 0; attempt < 40; attempt++) {
    text = await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    if (text === expected) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return text;
}

describe('extension in Chromium (English)', () => {
  let loaded: Loaded;
  beforeAll(async () => {
    loaded = await launch('en-US');
  });
  afterAll(async () => {
    await close(loaded);
  });

  it('flags the silent audio graph with the badge, a notification and the popup', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('silent-audio'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('silent-audio'));
    expect(tabId).toBeGreaterThan(0);
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await waitForHiddenAudio(loaded.worker, tabId);

    const title = await loaded.worker.evaluate(
      (id) => chrome.action.getTitle({ tabId: id }),
      tabId,
    );
    expect(title).toBe('Nunchi: 1 fingerprinting techniques on this page');
    // Created after the badge and the title are set.
    await expect
      .poll(
        async () => Object.keys(await loaded.worker.evaluate(() => chrome.notifications.getAll())),
        { timeout: 10_000 },
      )
      .toContainEqual(expect.stringContaining(`nunchi:${tabId}:`));

    const popup = await loaded.context.newPage();
    await popup.goto(`chrome-extension://${loaded.id}/popup.html?tabId=${tabId}`);
    await popup.getByText('Hidden audio context').waitFor();
    const text = (await popup.locator('body').textContent()) ?? '';
    expect(text).toContain('shop.example');
    expect(text).toContain('Nunchi only observes');
    expect(text).toContain(
      'OscillatorNode(sawtooth, 440 Hz) → AnalyserNode(fftSize 2048) → ScriptProcessorNode(bufferSize 4096) → GainNode(gain 0) → AudioDestinationNode',
    );
    expect(text).toContain('https://shop.example/silent-audio.js');
    await popup.close();
    await page.close();
  });

  it('counts every technique on the fingerprinting page', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('fingerprint'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('fingerprint'));
    // audio (offline), canvas, webgl, fonts, webrtc, server-side
    expect(await waitForBadge(loaded.worker, tabId, '6')).toBe('6');
    await page.close();
  });

  it('shows nothing for everyday API use', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('benign'));
    await page.waitForTimeout(1500);
    const tabId = await tabIdOf(loaded.worker, pageUrl('benign'));
    const text = await loaded.worker.evaluate(
      (id) => chrome.action.getBadgeText({ tabId: id }),
      tabId,
    );
    expect(text).toBe('');
    await page.close();
  });

  it('says in the popup that the page started workers it does not observe', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('workers'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('workers'));
    const popup = await loaded.context.newPage();
    await expect
      .poll(
        async () => {
          await popup.goto(`chrome-extension://${loaded.id}/popup.html?tabId=${tabId}`);
          return (await popup.locator('.workers').allTextContents()).join('');
        },
        { timeout: 10_000 },
      )
      .toBe('Workers and worklets this page started: 6. What their code does is not observed.');
    await popup.close();
    await page.close();
  });

  // Issue #64: code in a frame without a URL of its own is whose origin the frame has.
  it('gives code in blank and srcdoc frames to the site of the frame that made them', async () => {
    const third = 'inline in a third-party frame';
    const cases = [
      { name: 'own-blank', url: 'about:blank', origin: SITE, party: 'inline' },
      { name: 'own-srcdoc', url: 'about:srcdoc', origin: SITE, party: 'inline' },
      { name: 'widget-blank', url: 'about:blank', origin: TRACKER, party: third },
      { name: 'widget-srcdoc', url: 'about:srcdoc', origin: TRACKER, party: third },
      // Review of PR #104: a blank frame in a widget's blank frame is still the widget's.
      { name: 'widget-nested-blank', url: 'about:blank', origin: TRACKER, party: third },
      // Only the frame that holds a sandboxed srcdoc can write it, so its code is that frame's.
      {
        name: 'own-sandboxed-srcdoc',
        url: 'about:srcdoc',
        origin: SITE,
        sandboxed: true,
        party: 'inline in a sandboxed frame',
      },
      {
        name: 'widget-sandboxed-srcdoc',
        url: 'about:srcdoc',
        origin: TRACKER,
        sandboxed: true,
        party: third,
      },
      // Review of PR #104: a blank frame that an opaque frame made has an opaque origin too.
      {
        name: 'own-opaque-blank',
        url: 'about:blank',
        origin: 'null',
        party: 'inline in a sandboxed or unknown-origin frame',
      },
    ];
    for (const { name, url, origin, sandboxed, party } of cases) {
      const page = await loaded.context.newPage();
      await page.goto(pageUrl(name));
      const tabId = await tabIdOf(loaded.worker, pageUrl(name));
      expect(await waitForBadge(loaded.worker, tabId, '1'), name).toBe('1');
      const state = await storedState(loaded.worker, tabId, (s) =>
        (s?.findings ?? []).some((f) => f.id === 'canvas.readback'),
      );
      const scripts = state?.findings.find((f) => f.id === 'canvas.readback')?.scripts;
      expect(scripts, name).toEqual([expect.objectContaining({ url, origin })]);
      expect(scripts?.[0]?.sandboxed, name).toBe(sandboxed);
      const popup = await loaded.context.newPage();
      await popup.goto(`chrome-extension://${loaded.id}/popup.html?tabId=${tabId}`);
      await popup.locator('.scripts li').first().waitFor();
      expect(await popup.locator('.scripts .party').allTextContents(), name).toEqual([
        `${party} · 1 calls`,
      ]);
      const shown = (await popup.locator('.scripts .url').textContent()) ?? '';
      // The origin is shown only for code that is not the page's and has a known owner.
      expect(shown.endsWith(`(${origin})`), name).toBe(origin === TRACKER);
      expect(shown.includes('('), name).toBe(origin === TRACKER);
      await popup.close();
      await page.close();
    }
  });

  // Review finding extension-docs-2: document.open() erased the relay's listener.
  it('observes scripts in documents rebuilt with document.open() and document.write()', async () => {
    for (const name of ['open-after-load', 'iframe-open-write', 'iframe-write-only']) {
      const page = await loaded.context.newPage();
      // The write-only frame is never closed, so its page never finishes loading.
      await page.goto(pageUrl(name), { waitUntil: 'domcontentloaded' });
      const tabId = await tabIdOf(loaded.worker, pageUrl(name));
      expect(await waitForBadge(loaded.worker, tabId, '1'), name).toBe('1');
      await page.close();
    }
  });

  // Second round of extension-docs-2: the page asks for the channel, puts it into the document and
  // reopens the document to erase the relay's listener on it.
  it('gives the page no channel to put into a document it then reopens', async () => {
    for (const name of ['steal-open-top', 'steal-open-iframe']) {
      const page = await loaded.context.newPage();
      await page.goto(pageUrl(name), { waitUntil: 'domcontentloaded' });
      const tabId = await tabIdOf(loaded.worker, pageUrl(name));
      expect(await waitForBadge(loaded.worker, tabId, '1'), name).toBe('1');
      expect(
        await page.evaluate(() => (window as unknown as { __stolen?: string }).__stolen),
        name,
      ).toBe('undefined');
      await page.close();
    }
  });

  // Third round of extension-docs-2: document.open() erased the frame's pagehide flush, so what it
  // recorded just before it was removed or navigated away was never sent.
  it('sends what a reopened frame recorded just before it was removed or left', async () => {
    for (const name of ['open-remove-sync', 'open-nav']) {
      const page = await loaded.context.newPage();
      await page.goto(pageUrl(name), { waitUntil: 'domcontentloaded' });
      const tabId = await tabIdOf(loaded.worker, pageUrl(name));
      expect(await waitForBadge(loaded.worker, tabId, '1'), name).toBe('1');
      await page.close();
    }
  });

  // Fourth round of extension-docs-2: the document is reopened after it fingerprinted, which
  // erased the pagehide flush that would have sent it.
  it('sends what a document recorded before it was reopened and then left or removed', async () => {
    const names = ['probe-open-remove', 'probe-open-remove-later', 'foreign-open-remove'];
    for (const name of names) {
      const page = await loaded.context.newPage();
      await page.goto(pageUrl(name), { waitUntil: 'domcontentloaded' });
      const tabId = await tabIdOf(loaded.worker, pageUrl(name));
      expect(await waitForBadge(loaded.worker, tabId, '1'), name).toBe('1');
      await page.close();
    }
    const framed = await loaded.context.newPage();
    await framed.goto(pageUrl('frame-open-leaves'));
    await framed.waitForFunction(
      () => document.querySelector('iframe')?.contentWindow?.location.pathname === '/clean.html',
    );
    const framedId = await tabIdOf(loaded.worker, pageUrl('frame-open-leaves'));
    expect(await waitForBadge(loaded.worker, framedId, '1')).toBe('1');
    await framed.close();

    const left = await loaded.context.newPage();
    await left.goto(pageUrl('top-open-leave'));
    const landing = `${TRACKER}/landing.html`;
    await left.waitForURL(landing);
    const tabId = await tabIdOf(loaded.worker, landing);
    const of = (pages: StoredState[]) => pages.find((p) => p.url === pageUrl('top-open-leave'));
    const pages = await storedPrevious(
      loaded.worker,
      tabId,
      (stored) => (of(stored)?.findings.length ?? 0) > 0,
    );
    expect(of(pages)?.findings.map((f) => f.id)).toContain('canvas.readback');
    await left.close();
  });

  // Review finding extension-docs-r5-1: each write or open sent a batch of its own, and the relay
  // forwards 20 a second.
  it('loses nothing of a document that writes itself piece by piece', async () => {
    for (const [name, count] of [
      ['write-often', 40],
      ['frame-write-often', 25],
      ['frame-open-often', 25],
    ] as const) {
      const page = await loaded.context.newPage();
      await page.goto(pageUrl(name), { waitUntil: 'domcontentloaded' });
      const tabId = await tabIdOf(loaded.worker, pageUrl(name));
      const reads = (s: StoredState | undefined) =>
        s?.events.filter((e) => e.kind === 'canvas.readback').length;
      const state = await storedState(loaded.worker, tabId, (s) => reads(s) === count);
      expect([reads(state), state?.dropped], name).toEqual([count, 0]);
      await page.close();
    }
  });

  // Review finding extension-docs-2, sixth round: a script written into a finished frame removes it.
  it('sends what a frame recorded before a script written into it removes it', async () => {
    const names = [
      'write-remove',
      'writeln-remove',
      'write-remove-srcdoc',
      'write-remove-loading',
      'write-remove-parsed',
      'write-remove-inserted',
    ];
    for (const name of names) {
      const page = await loaded.context.newPage();
      await page.goto(pageUrl(name));
      const tabId = await tabIdOf(loaded.worker, pageUrl(name));
      expect(await waitForBadge(loaded.worker, tabId, '1'), name).toBe('1');
      await page.close();
    }
  });

  it('reports a readback whatever the page put in the place of its missing arguments', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('pollute-arguments'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('pollute-arguments'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await page.close();
  });

  // Review findings extension-docs-r5-2 and -r5-4.
  it('reports pages that change what promises and prototypes look like', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('pollute-prototypes'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('pollute-prototypes'));
    await waitForHiddenAudio(loaded.worker, tabId);
    const state = await storedState(loaded.worker, tabId, (s) => (s?.findings.length ?? 0) > 1);
    expect(state?.findings.map((f) => f.id)).toContain('canvas.readback');
    expect(state?.dropped).toBe(0);
    await page.close();
  });

  // Review finding extension-docs-r4-1: the page hides its audio graph from the observer.
  it('reports a silent audio graph of a page that lies about it', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('pollute-audio'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('pollute-audio'));
    await waitForHiddenAudio(loaded.worker, tabId);
    const state = await storedState(loaded.worker, tabId, (s) => (s?.events.length ?? 0) > 0);
    const graphs = state?.events.filter((e) => e.kind === 'audio.graph') ?? [];
    const types = graphs.flatMap((e) => (e.data.nodes as { type: string }[]).map((n) => n.type));
    expect(types).toContain('OscillatorNode');
    expect(types).not.toContain('MediaElementAudioSourceNode');
    await page.close();
  });

  // The hidden context is confirmed by a snapshot a second after the graph was built, on a timer
  // the page could cancel.
  it('confirms a silent audio graph of a page that cancels every timer', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('cancel-timers'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('cancel-timers'));
    await waitForHiddenAudio(loaded.worker, tabId);
    await page.close();
  });

  // Review finding extension-docs-r3-1: the page changes the built-ins it shares with the observer.
  it('reports a page that changed the built-ins it shares with the observer', async () => {
    for (const name of ['pollute-tojson', 'pollute-init', 'pollute-methods']) {
      const page = await loaded.context.newPage();
      await page.goto(pageUrl(name));
      const tabId = await tabIdOf(loaded.worker, pageUrl(name));
      expect(await waitForBadge(loaded.worker, tabId, '1'), name).toBe('1');
      const state = await storedState(loaded.worker, tabId, (s) => (s?.findings.length ?? 0) > 0);
      expect(
        state?.findings.map((f) => f.id),
        name,
      ).toContain('canvas.readback');
      await page.close();
    }
  });

  // Review finding extension-docs-r3-2: a ping made to fail by nesting, then a window listener
  // waiting for the channel to be offered again.
  it('keeps the channel from a page that makes a ping fail and asks again', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('depth-steal'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('depth-steal'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    expect(await page.evaluate(() => (window as unknown as { __stolen?: string }).__stolen)).toBe(
      'undefined',
    );
    await page.close();
  });

  // Review finding extension-docs-r3-3: Chromium gives a top-level document it unloads another
  // frame id than 0.
  it('keeps the last batch of a top-level document the tab leaves on its kept page', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('probe-then-leave'));
    const landing = `${TRACKER}/landing.html`;
    await page.waitForURL(landing);
    const tabId = await tabIdOf(loaded.worker, landing);
    const left = (pages: StoredState[]) => pages.find((p) => p.url === pageUrl('probe-then-leave'));
    const pages = await storedPrevious(
      loaded.worker,
      tabId,
      (stored) => (left(stored)?.findings.length ?? 0) > 0,
    );
    expect(left(pages)?.findings.map((f) => f.id)).toContain('canvas.readback');
    await page.close();
  });

  // Review finding extension-docs-r3-5: the popup waited for the page's answer without a limit.
  it('fills the popup while the page cannot answer', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('busy-after-probe'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('busy-after-probe'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    // The page's main thread is busy for the next 8 s.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const popup = await loaded.context.newPage();
    const started = Date.now();
    await popup.goto(`chrome-extension://${loaded.id}/popup.html?tabId=${tabId}`);
    await popup.getByText('Canvas readback').waitFor({ timeout: 4000 });
    expect(Date.now() - started).toBeLessThan(4000);
    await popup.close();
    await page.close({ runBeforeUnload: false });
  });

  // Review finding extension-docs-r2-4: a frame's last batch leaves while the frame is unloaded.
  it('keeps what a frame reported while it was being replaced', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('frame-leaves'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('frame-leaves'));
    // The frame moved on to the shop's site before its first timed flush.
    await page.waitForFunction(
      () => document.querySelector('iframe')?.contentWindow?.location.pathname === '/clean.html',
    );
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    const state = await storedState(loaded.worker, tabId, (s) => (s?.findings.length ?? 0) > 0);
    expect(state?.findings.map((f) => f.id)).toEqual(['canvas.readback']);
    await page.close();
  });

  it('reports every technique of a script that probes hundreds of fonts first', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('font-heavy'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('font-heavy'));
    // fonts, canvas, WebGL, WebRTC and the STUN server on a private address
    expect(await waitForBadge(loaded.worker, tabId, '5')).toBe('5');
    const state = await storedState(loaded.worker, tabId, (s) => (s?.events.length ?? 0) > 580);
    expect(state?.events.length).toBeGreaterThan(580);
    await page.close();
  });

  // Review finding extension-docs-8: element loads only webRequest sees, without double counting.
  it('reports element loads to local addresses, each request once', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('local-markup'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('local-markup'));
    const local = (s: StoredState | undefined) =>
      s?.findings.find((f) => f.id === 'local-network.request')?.facts;
    const state = await storedState(
      loaded.worker,
      tabId,
      (s) => ((local(s)?.targets as string[] | undefined)?.length ?? 0) >= 5,
    );
    expect(local(state)).toMatchObject({
      targets: ['10.0.0.1', '127.0.0.2', '192.168.0.1', '[::1]:8080', 'localhost:47998'],
      requests: 5,
    });
    const fetches = state?.events.filter((e) => String(e.data.url).includes('localhost:47998'));
    expect(fetches?.map((e) => e.api)).toEqual(['fetch']);
    await page.close();
  });

  // Review finding extension-docs-3: opening a local server is not a request of the page left.
  it('does not blame the page the user leaves for a navigation to localhost', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('clean'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('clean'));
    await page.goto(LOCALHOST_PAGE);
    await page.waitForTimeout(1500);
    const notifications = await loaded.worker.evaluate(() => chrome.notifications.getAll());
    expect(Object.keys(notifications).filter((key) => key.startsWith(`nunchi:${tabId}:`))).toEqual(
      [],
    );
    const badge = await loaded.worker.evaluate(
      (id) => chrome.action.getBadgeText({ tabId: id }),
      tabId,
    );
    expect(badge).toBe('');
    await page.close();
  });

  it('makes no network requests of its own', () => {
    const own = loaded.requests.filter(
      (url) => !url.startsWith('https://shop.example/') && !url.startsWith('chrome-extension://'),
    );
    // Only page traffic to the fixture site, its tracker script and its local test endpoints.
    expect(
      own.every((url) =>
        /^(https:\/\/(cdn|collect)\.tracker\.example|https?:\/\/(127\.0\.0\.1:47613|192\.168\.0\.1|10\.0\.0\.1|\[::1\]:8080|127\.0\.0\.2|localhost:4799[89])\/)/.test(
          url,
        ),
      ),
    ).toBe(true);
  });
});

// Review finding extension-docs-1: pages restored from the back/forward cache.
describe('extension in Chromium with the back/forward cache', () => {
  let loaded: Loaded | undefined;
  beforeAll(async () => {
    loaded = await launch('en-US', { bfcache: true });
  });
  afterAll(async () => {
    await close(loaded);
  });

  it('shows the restored page again and keeps observing it', async () => {
    if (!loaded) throw new Error('not launched');
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('canvas-probe'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('canvas-probe'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await page.goto(pageUrl('clean'));
    expect(await waitForBadge(loaded.worker, tabId, '')).toBe('');
    // A page restored from the cache fires pageshow, not load.
    await page.goBack({ waitUntil: 'commit' });
    await waitForRestore(page);
    // The page came back from the cache: no new document, no new content scripts.
    expect(
      await page.evaluate(() => (window as unknown as { __persisted: boolean[] }).__persisted),
    ).toEqual([false, true]);
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await page.evaluate(() => (window as unknown as { __probeWebgl: () => string }).__probeWebgl());
    expect(await waitForBadge(loaded.worker, tabId, '2')).toBe('2');
    await page.close();
  });

  // Second round: document.open() erased the relay's pageshow listener, so the restore went
  // unnoticed and the restored page's reports were rejected.
  it('notices the restore of a page that reopened its document', async () => {
    if (!loaded) throw new Error('not launched');
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('open-after-load'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('open-after-load'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await page.goto(pageUrl('clean'));
    expect(await waitForBadge(loaded.worker, tabId, '')).toBe('');
    await page.goBack({ waitUntil: 'commit' });
    // The probe script was written after load, so the only pageshow it saw is the restore.
    await page.waitForFunction(
      () => (window as unknown as { __persisted?: boolean[] }).__persisted?.length === 1,
    );
    expect(
      await page.evaluate(() => (window as unknown as { __persisted: boolean[] }).__persisted),
    ).toEqual([true]);
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await page.evaluate(() => (window as unknown as { __probeWebgl: () => string }).__probeWebgl());
    expect(await waitForBadge(loaded.worker, tabId, '2')).toBe('2');
    const state = await storedState(loaded.worker, tabId, (s) => s?.findings.length === 2);
    expect(state?.url).toBe(pageUrl('open-after-load'));
    await page.close();
  });

  // The page stops pageshow before the relay's listener, added again after document.open(), can
  // see it: the background learns of the restore by asking the tab's top-level document.
  it('notices the restore of a page that keeps pageshow from the relay', async () => {
    if (!loaded) throw new Error('not launched');
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('open-block-pageshow'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('open-block-pageshow'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    const canvas = () => page.evaluate(() => (window as unknown as { __canvas: number }).__canvas);
    await page.evaluate(() => {
      (window as unknown as { __kept: boolean }).__kept = true;
    });
    await page.goto(pageUrl('clean'));
    expect(await waitForBadge(loaded.worker, tabId, '')).toBe('');
    await page.goBack({ waitUntil: 'commit' });
    await page.waitForFunction(() => (window as unknown as { __kept?: boolean }).__kept === true);
    // Same window as before: the page was restored, not loaded again.
    expect(await canvas()).toBeGreaterThan(0);
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    const state = await storedState(loaded.worker, tabId, (s) => s?.findings.length === 1);
    expect(state?.url).toBe(pageUrl('open-block-pageshow'));
    await page.close();
  });

  // The browser stops an idle service worker after about 30 s; the back/forward cache keeps pages
  // for minutes.
  it('shows the restored page with its findings after the service worker was stopped', async (context) => {
    if (!loaded) throw new Error('not launched');
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('canvas-probe'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('canvas-probe'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await page.goto(pageUrl('clean'));
    expect(await waitForBadge(loaded.worker, tabId, '')).toBe('');
    // Let the page shown now reach storage, then lose everything the worker holds in memory.
    await page.waitForTimeout(800);
    const extension = await extensionPage(loaded);
    await stopWorker(loaded, page);
    await page.bringToFront();
    const misses = await cacheMisses(loaded, page);
    await page.goBack({ waitUntil: 'commit' });
    const shown = await shownTimes(page, 100);
    if (shown < 2 && misses().length > 0 && misses().every((reason) => reason === 'CacheFlushed')) {
      // Chromium empties its back/forward cache at times when it stops an extension's worker:
      // then there is no page to come back to. Any other reason would be the extension's.
      context.skip('Chromium emptied its back/forward cache');
    }
    expect(shown, 'pageshow events of the restored page').toBe(2);
    expect(await waitForBadge(extension, tabId, '1')).toBe('1');
    const state = await storedState(extension, tabId, (s) => s?.findings.length === 1);
    expect(state).toMatchObject({ url: pageUrl('canvas-probe') });
    expect(state?.findings.map((f) => f.id)).toEqual(['canvas.readback']);
    // Forward again: the page left is kept too.
    await page.goForward({ waitUntil: 'commit' });
    expect(await waitForBadge(extension, tabId, '')).toBe('');
    await extension.close();
    await page.close();
  });
});

describe('extension in Chromium (Korean)', () => {
  let loaded: Loaded | undefined;
  beforeAll(async () => {
    loaded = await launch('ko');
  });
  afterAll(async () => {
    await close(loaded);
  });

  it('shows the popup and options in Korean', async () => {
    if (!loaded) throw new Error('not launched');
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('silent-audio'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('silent-audio'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await waitForHiddenAudio(loaded.worker, tabId);
    const popup = await loaded.context.newPage();
    await popup.goto(`chrome-extension://${loaded.id}/popup.html?tabId=${tabId}`);
    await popup.getByText('숨은 오디오 컨텍스트').waitFor();
    expect(await popup.locator('body').textContent()).toContain('Nunchi는 관찰만 합니다');

    const options = await loaded.context.newPage();
    await options.goto(`chrome-extension://${loaded.id}/options.html`);
    await options.getByText('시스템 알림').waitFor();
    expect(await options.locator('#contribute').isDisabled()).toBe(true);
    await options.locator('input[value="off"]').check();
    await options.getByText('저장했습니다.').waitFor();
    const stored = await loaded.worker.evaluate(() => chrome.storage.local.get('settings'));
    expect(stored.settings).toEqual({ notifications: 'off', contribute: false });
  });
});
