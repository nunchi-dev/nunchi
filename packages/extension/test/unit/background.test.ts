/**
 * The background with a stand-in for the browser: a frame goes to the page of the top-level
 * document that contains it and waits for that one to announce itself (review finding
 * extension-docs-1), and a page too large for session storage does not cost other tabs their kept
 * pages (extension-docs-r4-2).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ObserverBatch } from '../../src/core/events.ts';
import type { StoredPage } from '../../src/extension/page-store.ts';

type Listener = (...args: unknown[]) => unknown;

/** A browser whose session storage holds `quota` characters of JSON. */
function fakeBrowser(quota = Number.MAX_SAFE_INTEGER) {
  const items = new Map<string, unknown>();
  const listeners: Record<string, Listener[]> = {};
  const event = (name: string) => ({
    addListener: (listener: Listener) => {
      const added = listeners[name] ?? [];
      listeners[name] = added;
      added.push(listener);
    },
  });
  const removed: string[] = [];
  const session = {
    get: async (keys: string | string[]) =>
      Object.fromEntries(
        (Array.isArray(keys) ? keys : [keys]).flatMap((key) =>
          items.has(key) ? [[key, structuredClone(items.get(key))]] : [],
        ),
      ),
    set: async (values: Record<string, unknown>) => {
      const next = new Map([...items, ...Object.entries(structuredClone(values))]);
      const size = [...next].reduce((n, [key, v]) => n + key.length + JSON.stringify(v).length, 0);
      if (size > quota) throw new Error('Session storage quota bytes exceeded.');
      for (const [key, value] of next) items.set(key, value);
    },
    remove: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        removed.push(key);
        items.delete(key);
      }
    },
  };
  /** What the tab's top-level document answers when asked who it is. */
  let who: (() => Promise<unknown>) | undefined;
  /** Frames by document id, as `webNavigation.getFrame` describes them. */
  const frames = new Map<string, Record<string, unknown>>();
  const quiet = async () => {};
  const chrome = {
    runtime: { id: 'nunchi', onMessage: event('message'), getURL: (path: string) => path },
    tabs: {
      onUpdated: event('updated'),
      onRemoved: event('removed'),
      sendMessage: async () => who?.(),
      update: quiet,
    },
    storage: { session, local: { get: async () => ({}) }, onChanged: event('storage') },
    action: {
      setBadgeText: quiet,
      setBadgeBackgroundColor: quiet,
      setTitle: quiet,
    },
    notifications: { create: quiet, clear: quiet, onClicked: event('clicked') },
    webRequest: { onBeforeRequest: event('request') },
    webNavigation: {
      getFrame: async (asked: { documentId?: string; tabId?: number; frameId?: number }) => {
        // The browser takes its time to answer.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return frames.get(asked.documentId ?? `${asked.tabId}:${asked.frameId}`) ?? null;
      },
    },
    windows: { update: quiet },
    i18n: { getMessage: (key: string) => key, getUILanguage: () => 'en' },
  };
  return {
    chrome,
    items,
    removed,
    answer: (next: () => Promise<unknown>) => {
      who = next;
    },
    /** What the browser answers about a frame, by document id or `tab:frame`. */
    frame: (key: string, details: Record<string, unknown>) => frames.set(key, details),
    /** The documents of these relays, outermost first, each in a frame of the one before. */
    nest: (...relays: string[]) => {
      relays.forEach((relay, depth) => {
        frames.set(
          `document-${relay}`,
          depth === 0
            ? { parentFrameId: -1, frameType: 'outermost_frame' }
            : {
                parentFrameId: depth === 1 ? 0 : depth,
                frameType: 'sub_frame',
                parentDocumentId: `document-${relays[depth - 1]}`,
              },
        );
      });
    },
    /** A message of the relay of one document of tab `tab`. */
    send: (message: Record<string, unknown>, tab: number, frameId = 0, tabUrl?: string) => {
      const sender = {
        id: 'nunchi',
        tab: { id: tab, ...(tabUrl === undefined ? {} : { url: tabUrl }) },
        frameId,
        documentId: `document-${String(message.relayDocId)}`,
        documentLifecycle: 'active',
      };
      for (const listener of listeners.message ?? []) listener(message, sender, () => {});
    },
  };
}

type Browser = ReturnType<typeof fakeBrowser>;

async function start(browser: Browser): Promise<void> {
  vi.resetModules();
  vi.stubGlobal('chrome', browser.chrome);
  await import('../../src/extension/background.ts');
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const batch = (url: string, events: ObserverBatch['events']): ObserverBatch => ({
  v: 1,
  doc: { id: '0123456789abcdef', url, top: false },
  events,
});
const readback = (data: Record<string, unknown> = {}): ObserverBatch['events'] => [
  { seq: 1, t: 1, kind: 'canvas.readback', api: 'HTMLCanvasElement.toDataURL', data },
];

/** What the background stored for a tab, once it matches. */
async function stored(
  browser: Browser,
  tab: number,
  matches: (page: StoredPage | undefined) => boolean,
): Promise<StoredPage | undefined> {
  let page: StoredPage | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    page = browser.items.get(`page:${tab}`) as StoredPage | undefined;
    if (matches(page)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return page;
}

describe('background', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const A = 'https://a.example/';
  const B = 'https://b.example/';
  const start7 = (relayDocId: string, url: string, top = true) => ({
    type: 'nunchi:doc-start',
    url,
    top,
    relayDocId,
  });
  const probe = (relayDocId: string, url: string) => ({
    type: 'nunchi:batch',
    batch: batch(url, readback()),
    relayDocId,
    top: false,
  });
  const FRAME = 'https://frame.example/f.html';
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // The messages and frames Chromium reports for a page that was prerendered, whose main thread is
  // busy when it is activated: its cross-site frame starts then, and announces itself like any
  // other frame, before its top-level document does.
  it('puts the frames of an activated page on that page, not on the one before', async () => {
    const browser = fakeBrowser();
    await start(browser);
    browser.nest('a');
    browser.nest('b', 'f', 'g');
    browser.send(start7('a', A), 7);
    await stored(browser, 7, (page) => page?.topDoc === 'a');

    for (const [relay, frameId] of [
      ['f', 5],
      ['g', 6],
    ] as const) {
      browser.send(start7(relay, FRAME, false), 7, frameId);
      browser.send(probe(relay, FRAME), 7, frameId);
    }
    // Nothing is put on A meanwhile.
    await pause(700);
    expect(await stored(browser, 7, () => true)).toMatchObject({ url: A, events: [], frames: [] });

    browser.send(start7('b', B), 7);
    const page = await stored(browser, 7, (p) => p?.topDoc === 'b' && p.events.length > 1);
    expect(page).toMatchObject({ url: B, dropped: 0 });
    expect([...(page?.frames ?? [])].sort()).toEqual(['f', 'g']);
    expect(page?.events.map((e) => e.kind)).toEqual(['canvas.readback', 'canvas.readback']);
    const previous = browser.items.get('previous:7') as StoredPage[];
    expect(previous.map((p) => [p.url, p.events.length])).toEqual([[A, 0]]);
  });

  it('puts a late frame of the page before on that page', async () => {
    const browser = fakeBrowser();
    await start(browser);
    browser.nest('a', 'f');
    browser.nest('b');
    browser.send(start7('a', A), 7);
    browser.send(start7('b', B), 7);
    browser.send(start7('f', FRAME, false), 7, 5);
    browser.send(probe('f', FRAME), 7, 5);
    const previous = () => browser.items.get('previous:7') as StoredPage[] | undefined;
    for (let i = 0; i < 60 && !previous()?.[0]?.events.length; i++) await pause(50);
    expect(previous()?.map((p) => [p.url, p.frames, p.events.length])).toEqual([[A, ['f'], 1]]);
    const shown = await stored(browser, 7, (p) => p?.url === B);
    expect(shown).toMatchObject({ url: B, frames: [], events: [] });
  });

  // Review finding extension-docs-r6-3: the background wakes to all of this at once.
  it('puts a frame that is gone on the page shown when it announced itself', async () => {
    const browser = fakeBrowser();
    await start(browser);
    browser.nest('a');
    browser.nest('b');
    browser.send(start7('a', A), 7);
    browser.send(start7('f', FRAME, false), 7, 5);
    browser.send(probe('f', FRAME), 7, 5);
    browser.send(start7('b', B), 7);
    const previous = () => browser.items.get('previous:7') as StoredPage[] | undefined;
    for (let i = 0; i < 60 && !previous()?.[0]?.events.length; i++) await pause(50);
    expect(previous()?.map((p) => [p.url, p.frames, p.events.length])).toEqual([[A, ['f'], 1]]);
    const shown = await stored(browser, 7, (p) => p?.url === B);
    expect(shown).toMatchObject({ url: B, frames: [], events: [], dropped: 0 });
  });

  it('finds the page of a document that is gone by the frame that held it', async () => {
    const browser = fakeBrowser();
    await start(browser);
    browser.nest('a');
    browser.nest('b', 'f');
    browser.frame('7:6', {
      parentFrameId: 5,
      frameType: 'sub_frame',
      parentDocumentId: 'document-f',
    });
    // One inside a document that is gone.
    browser.frame('document-g', {
      parentFrameId: 6,
      frameType: 'sub_frame',
      parentDocumentId: 'document-gone',
    });
    browser.send(start7('a', A), 7);
    await stored(browser, 7, (page) => page?.topDoc === 'a');
    for (const [relay, frameId] of [
      ['gone', 6],
      ['g', 8],
    ] as const) {
      browser.send(start7(relay, FRAME, false), 7, frameId);
      browser.send(probe(relay, FRAME), 7, frameId);
    }
    await pause(200);
    browser.send(start7('b', B), 7);
    const page = await stored(browser, 7, (p) => p?.topDoc === 'b' && p.events.length > 1);
    expect([...(page?.frames ?? [])].sort()).toEqual(['g', 'gone']);
  });

  // A blob: or javascript: frame, of which Chromium says nothing.
  it('asks who is shown before it places a frame nobody knows in a tab at another URL', async () => {
    const browser = fakeBrowser();
    await start(browser);
    let reply: (answer: unknown) => void = () => {};
    let asked = 0;
    browser.answer(() => {
      asked += 1;
      return new Promise((resolve) => {
        reply = resolve;
      });
    });
    browser.send(start7('a', A), 7);
    await stored(browser, 7, (page) => page?.topDoc === 'a');
    browser.send(start7('f', 'about:blank', false), 7, 5, B);
    browser.send(probe('f', 'about:blank'), 7, 5);
    await pause(700);
    expect(asked).toBe(1);
    expect(await stored(browser, 7, () => true)).toMatchObject({ url: A, frames: [], events: [] });
    reply({ relayDocId: 'b', url: B });
    const page = await stored(browser, 7, (p) => p?.topDoc === 'b' && p.events.length > 0);
    expect(page).toMatchObject({ url: B, frames: ['f'], dropped: 0 });
    const previous = browser.items.get('previous:7') as StoredPage[];
    expect(previous.map((p) => [p.url, p.frames, p.events.length])).toEqual([[A, [], 0]]);
  });

  it('places it on the page shown when that is the one, or the tab is where it was', async () => {
    const browser = fakeBrowser();
    await start(browser);
    let asked = 0;
    browser.answer(async () => {
      asked += 1;
      return { relayDocId: 'a', url: `${A}cart` };
    });
    browser.send(start7('a', A), 7);
    // The page changed its own URL; then only the hash.
    browser.send(start7('f', 'about:blank', false), 7, 5, `${A}cart`);
    browser.send(start7('g', 'about:blank', false), 7, 6, `${A}#top`);
    browser.send(start7('h', 'about:blank', false), 7, 8);
    const page = await stored(browser, 7, (p) => (p?.frames.length ?? 0) > 2);
    expect([...(page?.frames ?? [])].sort()).toEqual(['f', 'g', 'h']);
    expect(page).toMatchObject({ url: A, topDoc: 'a' });
    expect(asked).toBe(1);
  });

  it('puts a frame the browser does not know on the page shown', async () => {
    const browser = fakeBrowser();
    await start(browser);
    browser.send(start7('a', A), 7);
    browser.send(start7('f', FRAME, false), 7, 5);
    const page = await stored(browser, 7, (p) => (p?.frames.length ?? 0) > 0);
    expect(page?.frames).toEqual(['f']);
  });

  it('counts as lost what a frame of a page that never announced itself reports', async () => {
    vi.useFakeTimers();
    try {
      const browser = fakeBrowser();
      vi.resetModules();
      vi.stubGlobal('chrome', browser.chrome);
      await import('../../src/extension/background.ts');
      browser.nest('a');
      browser.nest('b', 'f');
      browser.send(start7('a', A), 7);
      await vi.advanceTimersByTimeAsync(1000);
      browser.send(start7('f', FRAME, false), 7, 5);
      browser.send(probe('f', FRAME), 7, 5);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(browser.items.get('page:7')).toMatchObject({ url: A, events: [], dropped: 0 });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(browser.items.get('page:7')).toMatchObject({
        url: A,
        events: [],
        frames: [],
        dropped: 1,
      });
      // The page announces itself after all: from then on the frame is its.
      browser.send(start7('b', B), 7);
      await vi.advanceTimersByTimeAsync(1000);
      browser.send(probe('f', FRAME), 7, 5);
      await vi.advanceTimersByTimeAsync(1000);
      expect(browser.items.get('page:7')).toMatchObject({ url: B, frames: ['f'], dropped: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what it stored of other tabs when a page is too large for storage', async () => {
    const browser = fakeBrowser(150_000);
    const keep = (tab: number) => [
      {
        v: 1,
        tabId: tab,
        url: `https://${tab}.example/`,
        docs: [],
        events: [],
        text: 'x'.repeat(20_000),
      },
    ];
    for (const tab of [1, 2, 3]) browser.items.set(`previous:${tab}`, keep(tab));
    browser.items.set('previous-index', [
      { tabId: 1, chars: 20_000, at: 1 },
      { tabId: 2, chars: 20_000, at: 2 },
      { tabId: 3, chars: 20_000, at: 3 },
    ]);
    const before = new Map(browser.items);
    await start(browser);
    browser.send(
      { type: 'nunchi:doc-start', url: 'https://big.example/', top: true, relayDocId: 'x' },
      9,
    );
    const url = 'https://big.example/';
    const large = () => readback({ text: 'y'.repeat(15_000) });
    const post = (events: ObserverBatch['events']) => {
      const message = {
        type: 'nunchi:batch',
        batch: { ...batch(url, events), doc: { id: 'aaaaaaaaaaaaaaaa', url, top: true } },
        relayDocId: 'x',
        top: true,
      };
      browser.send(message, 9);
    };
    // Larger than everything together: storing it cannot succeed, whatever is removed.
    for (let i = 0; i < 12; i++) post(large());
    await new Promise((resolve) => setTimeout(resolve, 1500));
    for (const tab of [1, 2, 3]) {
      expect(browser.items.get(`previous:${tab}`)).toEqual(before.get(`previous:${tab}`));
    }
    const passes = () => browser.removed.filter((key) => /^previous:[123]$/.test(key)).length;
    expect(passes()).toBe(3);
    // The same page, larger still: the kept pages are not touched again.
    post(readback());
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(passes()).toBe(3);
    expect(browser.items.has('page:9')).toBe(false);
  });

  it('removes other tabs kept pages, oldest first, when that makes room', async () => {
    const browser = fakeBrowser(150_000);
    const keep = (tab: number) => [
      {
        v: 1,
        tabId: tab,
        url: `https://${tab}.example/`,
        docs: [],
        events: [],
        text: 'x'.repeat(40_000),
      },
    ];
    for (const tab of [1, 2, 3]) browser.items.set(`previous:${tab}`, keep(tab));
    browser.items.set('previous-index', [
      { tabId: 3, chars: 40_000, at: 3 },
      { tabId: 1, chars: 40_000, at: 1 },
      { tabId: 2, chars: 40_000, at: 2 },
    ]);
    await start(browser);
    const url = 'https://page.example/';
    browser.send({ type: 'nunchi:doc-start', url, top: true, relayDocId: 'x' }, 9);
    const message = {
      type: 'nunchi:batch',
      batch: {
        ...batch(url, readback({ text: 'y'.repeat(15_000) })),
        doc: { id: 'aaaaaaaaaaaaaaaa', url, top: true },
      },
      relayDocId: 'x',
      top: true,
    };
    for (let i = 0; i < 4; i++) browser.send(message, 9);
    const page = await stored(browser, 9, (p) => (p?.events.length ?? 0) === 4);
    expect(page?.events).toHaveLength(4);
    expect([1, 2, 3].map((tab) => browser.items.has(`previous:${tab}`))).toEqual([
      false,
      true,
      true,
    ]);
  });
});
