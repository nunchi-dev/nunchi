/**
 * The background with a stand-in for the browser: a frame of a page that was prerendered waits
 * until the tab says which page it shows (review finding extension-docs-1), and a page too large
 * for session storage does not cost other tabs their kept pages (extension-docs-r4-2).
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
  /** Answers a question to the tab's top-level document (`nunchi:who`). */
  let who: (() => Promise<unknown>) | undefined;
  const quiet = async () => {};
  const chrome = {
    runtime: { id: 'nunchi', onMessage: event('message'), getURL: (path: string) => path },
    tabs: {
      onUpdated: event('updated'),
      onRemoved: event('removed'),
      sendMessage: async (_tab: number, message: { type: string }) =>
        message.type === 'nunchi:who' ? who?.() : undefined,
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
    windows: { update: quiet },
    i18n: { getMessage: (key: string) => key, getUILanguage: () => 'en' },
  };
  return {
    chrome,
    items,
    removed,
    answer: (next: (() => Promise<unknown>) | undefined) => {
      who = next;
    },
    /** A message of the relay of one document of tab `tab`. */
    send: (message: Record<string, unknown>, tab: number, frameId = 0) => {
      const sender = {
        id: 'nunchi',
        tab: { id: tab },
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

  // The tab shows A; B, which was prerendered, was activated, but B's busy top-level document has
  // announced nothing yet when its cross-site frame does.
  it('puts the frames of an activated page on that page, not on the one before', async () => {
    const browser = fakeBrowser();
    await start(browser);
    const a = 'https://a.example/';
    const b = 'https://b.example/';
    const frame = 'https://frame.example/f.html';
    browser.send({ type: 'nunchi:doc-start', url: a, top: true, relayDocId: 'a' }, 7);
    await stored(browser, 7, (page) => page?.topDoc === 'a');

    let reply: (answer: unknown) => void = () => {};
    browser.answer(() => new Promise((resolve) => (reply = resolve)));
    const announced = { type: 'nunchi:doc-start', url: frame, top: false, relayDocId: 'f' };
    browser.send({ ...announced, prerendered: true }, 7, 5);
    const message = {
      type: 'nunchi:batch',
      batch: batch(frame, readback()),
      relayDocId: 'f',
      top: false,
    };
    browser.send(message, 7, 5);
    // Nothing is put anywhere while the tab has not said which page it shows.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect((await stored(browser, 7, () => true))?.events).toEqual([]);

    reply({ relayDocId: 'b', url: b });
    const page = await stored(browser, 7, (p) => p?.topDoc === 'b' && p.events.length > 0);
    expect(page).toMatchObject({ url: b, frames: ['f'] });
    expect(page?.events.map((e) => e.kind)).toEqual(['canvas.readback']);
    // B's own announcement changes nothing more, and A keeps nothing of it.
    browser.send({ type: 'nunchi:doc-start', url: b, top: true, relayDocId: 'b' }, 7);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect((await stored(browser, 7, () => true))?.events).toHaveLength(1);
    const previous = browser.items.get('previous:7') as StoredPage[];
    expect(previous.map((p) => [p.url, p.events.length])).toEqual([[a, 0]]);
  });

  it('places a frame of a page that was never prerendered at once', async () => {
    const browser = fakeBrowser();
    await start(browser);
    let asked = 0;
    browser.answer(async () => {
      asked += 1;
    });
    browser.send(
      { type: 'nunchi:doc-start', url: 'https://a.example/', top: true, relayDocId: 'a' },
      7,
    );
    const frame = {
      type: 'nunchi:doc-start',
      url: 'https://f.example/',
      top: false,
      relayDocId: 'f',
    };
    browser.send(frame, 7, 5);
    const page = await stored(browser, 7, (p) => (p?.frames.length ?? 0) > 0);
    expect(page?.frames).toEqual(['f']);
    expect(asked).toBe(0);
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
