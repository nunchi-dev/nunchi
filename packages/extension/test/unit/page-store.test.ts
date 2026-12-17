import { describe, expect, it } from 'vitest';
import type { ObserverBatch } from '../../src/core/events.ts';
import {
  addBatch,
  addEvents,
  adoptDocument,
  badgeFor,
  batchSource,
  budgetStoredPrevious,
  countLost,
  documentOrigin,
  documentOwner,
  MAX_PAGE_CHARS,
  MAX_PAGE_DOCUMENTS,
  MAX_PAGE_EVENTS,
  MAX_PAGE_FRAMES,
  MAX_PREVIOUS_PAGES,
  MAX_STORED_PREVIOUS_TOTAL_CHARS,
  newPage,
  pendingNotifications,
  previousPageOf,
  previousPageOfFrame,
  previousToStore,
  registerFrame,
  restorePage,
  restorePrevious,
  restoreStoredPrevious,
  type StoredPage,
  showDocument,
  showsUnannouncedDocument,
  startDocument,
  type TabPages,
  toStored,
  toView,
  WEB_REQUEST_DOC,
} from '../../src/extension/page-store.ts';
import { DOC, event, hiddenAudio, PAGE } from './builders.ts';

const batch = (events: ObserverBatch['events'], doc = DOC): ObserverBatch => ({
  v: 1,
  doc,
  events,
});
const top = { relayDocId: 'relay-1', top: true };

describe('page store', () => {
  it('counts the workers a page started, also those beyond the observer limits', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    const start = (api: string) =>
      event('worker.start', { type: 'dedicated', scheme: 'blob' }, { api });
    addBatch(
      state,
      {
        ...batch([start('Worker'), start('SharedWorker')]),
        suppressed: { 'worker.start Worker': 4 },
      },
      top,
    );
    expect(toView(state).workers).toBe(6);
    expect(toView(newPage(8, PAGE, 'relay-2', 1000)).workers).toBe(0);
  });

  // Issue #64.
  it('puts the origin from the browser or the relay on a document, never the one of the batch', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    state.frames.push('relay-2');
    const canvas = {
      canvas: 1,
      method: 'toDataURL',
      context: '2d',
      width: 220,
      height: 30,
      text: true,
      connected: false,
      offscreen: false,
    };
    const blank = { id: '0123456789abcdef', url: 'about:blank', top: false };
    const claimed = { ...blank, origin: 'https://shop.example' } as typeof blank;
    const frame = { relayDocId: 'relay-2', top: false };
    addBatch(state, batch([event('canvas.readback', canvas, { script: 'about:blank' })], claimed), {
      ...frame,
      origin: 'https://widget.example',
    });
    expect(state.events[0]?.doc).toEqual({ ...blank, origin: 'https://widget.example' });
    expect(state.findings[0]?.scripts).toEqual([
      expect.objectContaining({ url: 'about:blank', origin: 'https://widget.example' }),
    ]);
    // A document keeps the origin of its first batch, so that it is stored once.
    addBatch(state, batch([event('canvas.readback', canvas, { script: 'about:blank' })], claimed), {
      ...frame,
      origin: 'https://other.example',
    });
    expect(state.events[1]?.doc).toEqual({ ...blank, origin: 'https://widget.example' });
    // Without a known origin the document has none, whatever the batch said.
    const other = { ...claimed, id: 'fedcba9876543210' };
    addBatch(
      state,
      batch([event('canvas.readback', canvas, { script: 'about:blank' })], other),
      frame,
    );
    expect(state.events[2]?.doc).toEqual({ ...blank, id: 'fedcba9876543210' });
    // Kept through storage, each document once.
    const stored = toStored(state);
    expect(stored.docs).toHaveLength(2);
    const restored = restorePage(JSON.parse(JSON.stringify(stored)));
    expect(restored?.events.map((e) => e.doc.origin)).toEqual([
      'https://widget.example',
      'https://widget.example',
      undefined,
    ]);
    // The pinned origin outlives the events that carried it, and storage.
    if (!restored) throw new Error('not restored');
    restored.events = [];
    delete restored.chars;
    addBatch(
      restored,
      batch([event('canvas.readback', canvas, { script: 'about:blank' })], claimed),
      { ...frame, origin: 'https://other.example' },
    );
    expect(restored.events[0]?.doc.origin).toBe('https://widget.example');
    // The page makes document ids, so the same id through another relay keeps its own origin.
    state.frames.push('relay-3');
    addBatch(state, batch([event('canvas.readback', canvas, { script: 'about:blank' })], claimed), {
      relayDocId: 'relay-3',
      top: false,
      origin: 'https://other.example',
    });
    expect(state.events[3]?.doc).toEqual({ ...blank, origin: 'https://other.example' });
    expect(state.owners?.[blank.id]).toEqual({
      relay: 'relay-2',
      origin: 'https://widget.example',
    });
    const again = restorePage(JSON.parse(JSON.stringify(toStored(state))));
    expect(toStored(state).docs).toHaveLength(3);
    expect(again?.events.map((e) => e.doc.origin)).toEqual([
      'https://widget.example',
      'https://widget.example',
      undefined,
      'https://other.example',
    ]);
  });

  it('gives a sandboxed srcdoc document to the frame that holds it', () => {
    expect(documentOwner('null', 'https://widget.example')).toEqual({
      origin: 'https://widget.example',
      sandboxed: true,
    });
    // Only an opaque document takes the origin of the frame that holds it.
    expect(documentOwner('https://shop.example', 'https://widget.example')).toEqual({
      origin: 'https://shop.example',
    });
    expect(documentOwner('null', 'null')).toEqual({ origin: 'null' });
    expect(documentOwner('null', 'https://widget.example/x')).toEqual({ origin: 'null' });
    expect(documentOwner('null', undefined)).toEqual({ origin: 'null' });
    expect(documentOwner(undefined, 'https://widget.example')).toEqual({});
    const state = newPage(7, PAGE, 'relay-1', 1000);
    state.frames.push('relay-2');
    const srcdoc = { id: '0123456789abcdef', url: 'about:srcdoc', top: false };
    addBatch(state, batch(hiddenAudio(), srcdoc), {
      relayDocId: 'relay-2',
      top: false,
      ...documentOwner('null', 'https://shop.example'),
    });
    expect(state.events[0]?.doc).toEqual({
      ...srcdoc,
      origin: 'https://shop.example',
      sandboxed: true,
    });
    const restored = restorePage(JSON.parse(JSON.stringify(toStored(state))));
    expect(restored?.events[0]?.doc.sandboxed).toBe(true);
  });

  it('takes the origin of the browser first, then of the relay, and only a serialized one', () => {
    expect(documentOrigin('https://a.example', 'https://b.example')).toBe('https://a.example');
    expect(documentOrigin(undefined, 'https://b.example')).toBe('https://b.example');
    expect(documentOrigin('null', 'https://b.example')).toBe('null');
    expect(documentOrigin('about:blank', 'https://b.example:8443')).toBe('https://b.example:8443');
    expect(documentOrigin(42, 'https://b.example/x')).toBeUndefined();
    expect(documentOrigin(`https://${'a'.repeat(3000)}.example`, undefined)).toBeUndefined();
  });

  it('derives findings, badge and view from batches', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    expect(addBatch(state, batch(hiddenAudio()), top)).toBe(true);
    expect(state.findings.map((f) => f.id)).toEqual(['audio.hidden-context']);
    // Stored with the page: without the complete lists of the events a finding rests on.
    expect(Object.keys(state.findings[0] ?? {})).not.toContain('basis');
    expect(Object.keys(state.findings[0] ?? {})).not.toContain('events');
    expect(badgeFor(state)).toEqual({ text: '1', color: '#B91C1C', count: 1 });
    const view = toView(state);
    expect(view.techniques).toEqual(['audio']);
    expect(Object.keys(view.evidence)).toEqual(['0', '1', '2', '3', '4']);
    expect(view.documents).toBe(1);
  });

  it('ignores late batches from an earlier top-level document', () => {
    const state = newPage(7, PAGE, 'relay-2', 1000);
    const stale = { relayDocId: 'relay-1', top: true };
    expect(addBatch(state, batch([event('font.local-access', {})]), stale)).toBe(false);
    expect(state.events).toEqual([]);
  });

  // Review finding extension-docs-6: a frame of the previous page reporting late.
  it('accepts frame batches only from frame documents that started under this page', () => {
    const state = newPage(7, PAGE, 'relay-2', 1000);
    const frame = { relayDocId: 'frame-of-earlier-page', top: false };
    expect(addBatch(state, batch([event('canvas.readback', {})]), frame)).toBe(false);
    expect(state.events).toEqual([]);
    registerFrame(state, 'frame-of-this-page');
    expect(
      addBatch(state, batch([event('font.local-access', {})]), {
        relayDocId: 'frame-of-this-page',
        top: false,
      }),
    ).toBe(true);
    expect(state.events).toHaveLength(1);
  });

  // Review finding extension-docs-r2-2: a long-lived page starts more frames than it remembers.
  it('forgets the least recently used frames instead of refusing new ones', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    for (let i = 0; i < MAX_PAGE_FRAMES; i++) registerFrame(state, `frame-${i}`);
    const frame = (id: string) => ({ relayDocId: id, top: false });
    // The first frame still reports, so the second is now the least recently used.
    expect(addBatch(state, batch([event('font.local-access', {})]), frame('frame-0'))).toBe(true);
    registerFrame(state, 'frame-new');
    expect(state.frames).toHaveLength(MAX_PAGE_FRAMES);
    expect(addBatch(state, batch([event('canvas.readback', {})]), frame('frame-new'))).toBe(true);
    expect(addBatch(state, batch([event('canvas.readback', {})]), frame('frame-0'))).toBe(true);
    expect(addBatch(state, batch([event('canvas.readback', {})]), frame('frame-1'))).toBe(false);
  });

  it('never forgets the top-level document id', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    adoptDocument(state, 'top-document', true);
    for (let i = 0; i < 2 * MAX_PAGE_FRAMES; i++) adoptDocument(state, `frame-document-${i}`);
    expect(state.documentIds).toHaveLength(MAX_PAGE_FRAMES + 1);
    expect(state.documentIds).toContain('top-document');
    expect(state.documentIds).toContain(`frame-document-${2 * MAX_PAGE_FRAMES - 1}`);
    expect(state.documentIds).not.toContain('frame-document-0');
  });

  // Review finding: the page makes document ids, so it could grow the list of documents without end.
  it('forgets the least recently used documents and their owners', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    const doc = (i: number) => ({ id: i.toString(16).padStart(16, '0'), url: PAGE, top: true });
    const source = { ...top, origin: 'https://example.test' };
    for (let i = 0; i < MAX_PAGE_DOCUMENTS; i++) addBatch(state, batch([], doc(i)), source);
    // The first document still reports, so the second is now the least recently used.
    addBatch(state, batch([], doc(0)), source);
    addBatch(state, batch([], doc(MAX_PAGE_DOCUMENTS)), source);
    expect(state.documents).toHaveLength(MAX_PAGE_DOCUMENTS);
    expect(Object.keys(state.owners ?? {})).toHaveLength(MAX_PAGE_DOCUMENTS);
    expect(state.documents).toContain(doc(0).id);
    expect(state.documents).not.toContain(doc(1).id);
    expect(state.owners?.[doc(1).id]).toBeUndefined();
    expect(state.owners?.[doc(MAX_PAGE_DOCUMENTS).id]).toEqual({
      relay: 'relay-1',
      origin: 'https://example.test',
    });
    // A page stored with more documents, or owners of forgotten ones, is trimmed when restored.
    const stored = JSON.parse(JSON.stringify(toStored(state)));
    stored.documents.unshift('ffffffffffffffff');
    stored.owners.ffffffffffffffff = { relay: 'relay-1' };
    stored.owners[doc(1).id] = { relay: 'relay-1' };
    const restored = restorePage(stored);
    expect(restored?.documents).toEqual(state.documents);
    expect(Object.keys(restored?.owners ?? {}).sort()).toEqual([...state.documents].sort());
  });

  it('counts the events of a batch the page has no place for', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    const lost = { ...batch([event('canvas.readback', {}), event('canvas.readback', {})]) };
    countLost(state, { ...lost, dropped: 3 });
    expect(state.dropped).toBe(5);
    expect(state.events).toEqual([]);
  });

  // Review finding extension-docs-5: events cut or lost on the way are counted.
  it('counts the events a batch reports as dropped', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    addBatch(state, { ...batch([event('font.local-access', {})]), dropped: 12 }, top);
    expect(state.dropped).toBe(12);
    expect(toView(state).dropped).toBe(12);
  });

  // Review finding extension-docs-8: one request reported by webRequest and by the observer.
  it('keeps one report of a request seen by both webRequest and the observer', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    const url = 'http://localhost:47999/status';
    addEvents(state, [
      event(
        'net.request',
        { url, target: 'loopback' },
        {
          api: 'webRequest.xmlhttprequest',
          doc: { id: WEB_REQUEST_DOC, url: PAGE, top: true },
        },
      ),
    ]);
    addBatch(
      state,
      batch([event('net.request', { url, target: 'loopback' }, { api: 'fetch' })]),
      top,
    );
    expect(state.events.map((e) => e.api)).toEqual(['fetch']);
    expect(state.findings.find((f) => f.id === 'local-network.request')?.facts).toMatchObject({
      requests: 1,
      apis: ['fetch'],
    });
  });

  it('adopts the first top-level relay when the page started without one', () => {
    const state = newPage(7, PAGE, '', 1000);
    addBatch(state, batch([]), top);
    expect(state.topDoc).toBe('relay-1');
  });

  it('caps stored events and counts the rest', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    addEvents(
      state,
      Array.from({ length: MAX_PAGE_EVENTS + 5 }, () => event('webgl.enumerate', {})),
    );
    expect(state.events).toHaveLength(MAX_PAGE_EVENTS);
    expect(state.dropped).toBe(5);
  });

  // Review finding extension-docs-r4-2: one page with large events filled session storage.
  it('caps how much a page keeps, and counts the rest', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    const big = Array.from({ length: 200 }, () =>
      event('net.request', { url: 'x'.repeat(15_000) }),
    );
    addBatch(state, batch(big), top);
    expect(state.events.length).toBeLessThan(200);
    expect(state.events.length).toBeGreaterThan(90);
    expect(state.dropped).toBe(200 - state.events.length);
    expect(JSON.stringify(toStored(state)).length).toBeLessThan(MAX_PAGE_CHARS + 10_000);
    // The count survives a restart of the background.
    const restored = restorePage(JSON.parse(JSON.stringify(toStored(state))));
    expect(restored?.chars).toBe(state.chars);
    addBatch(restored as NonNullable<typeof restored>, batch(big.slice(0, 3)), top);
    expect(restored?.events).toHaveLength(state.events.length);
  });

  it('stores the document of its events once, and reads pages stored the older way', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    const frame = { id: 'doc-2', url: `https://ads.example/${'p'.repeat(2000)}`, top: false };
    registerFrame(state, 'frame-1');
    addBatch(state, batch(hiddenAudio()), top);
    addBatch(state, batch([event('canvas.readback', {}, { doc: frame })], frame), {
      relayDocId: 'frame-1',
      top: false,
    });
    const stored = JSON.parse(JSON.stringify(toStored(state))) as StoredPage;
    expect(stored.docs).toEqual([DOC, frame]);
    expect(JSON.stringify(stored).split('https://ads.example/')).toHaveLength(2);
    expect(restorePage(stored)).toEqual(state);
    expect(toView(restorePage(stored) as NonNullable<ReturnType<typeof restorePage>>)).toEqual(
      toView(state),
    );
    // Stored before: a copy of the document in every event.
    expect(restorePage(JSON.parse(JSON.stringify(state)))?.events).toEqual(state.events);
  });

  it('notifies once per finding and honours the setting', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    addBatch(state, batch([...hiddenAudio(), event('font.local-access', {})]), top);
    expect(pendingNotifications(state, 'off')).toEqual([]);
    expect(pendingNotifications(state, 'high').map((f) => f.id)).toEqual(['audio.hidden-context']);
    expect(pendingNotifications(state, 'all').map((f) => f.id)).toEqual([
      'audio.hidden-context',
      'fonts.probing',
    ]);
    state.notified.push('audio.hidden-context');
    expect(pendingNotifications(state, 'high')).toEqual([]);
  });

  it('shows an empty amber-free badge for clean pages', () => {
    expect(badgeFor(newPage(1, PAGE, 'r', 0)).text).toBe('');
    expect(badgeFor(undefined).count).toBe(0);
  });

  it('restores only states of the current shape', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    expect(restorePage(JSON.parse(JSON.stringify(state)))).toEqual(state);
    const { frames: _frames, ...older } = state;
    expect(restorePage(JSON.parse(JSON.stringify(older)))?.frames).toEqual([]);
    expect(restorePage({ v: 0 })).toBeUndefined();
    expect(restorePage(undefined)).toBeUndefined();
  });

  // Review finding extension-docs-1: Back and Forward through the back/forward cache.
  it('brings a page back with its findings when its document returns from the cache', () => {
    const tab: TabPages = { current: undefined, previous: [] };
    const a = startDocument(tab, 7, 'https://a.example/', 'doc-a', 1000);
    addBatch(a, batch(hiddenAudio()), { relayDocId: 'doc-a', top: true });
    const b = startDocument(tab, 7, 'https://b.example/', 'doc-b', 2000);
    expect(tab.current).toBe(b);
    expect(b.findings).toEqual([]);
    // Back: A's document is shown again; its later batches are accepted again.
    const shown = showDocument(tab, 7, 'https://a.example/', 'doc-a', 3000);
    expect(shown).toBe(a);
    expect(tab.current?.findings.map((f) => f.id)).toEqual(['audio.hidden-context']);
    expect(
      addBatch(shown, batch([event('font.local-access', {})]), { relayDocId: 'doc-a', top: true }),
    ).toBe(true);
    // Forward: B comes back too.
    expect(showDocument(tab, 7, 'https://b.example/', 'doc-b', 4000)).toBe(b);
    // A document no longer kept starts a fresh page that accepts its batches.
    const unknown = showDocument(tab, 7, 'https://c.example/', 'doc-c', 5000);
    expect(unknown).toMatchObject({ url: 'https://c.example/', topDoc: 'doc-c', events: [] });
    expect(tab.previous.length).toBeLessThanOrEqual(MAX_PREVIOUS_PAGES);
  });

  // Second round of extension-docs-1: history.go(-3), and a background that was restarted.
  it('keeps as many earlier pages as the back/forward cache, and gets them back from storage', () => {
    const tab: TabPages = { current: undefined, previous: [] };
    const first = startDocument(tab, 7, 'https://a.example/0', 'doc-0', 0);
    addBatch(first, batch(hiddenAudio()), { relayDocId: 'doc-0', top: true });
    for (let i = 1; i <= MAX_PREVIOUS_PAGES + 2; i++) {
      startDocument(tab, 7, `https://a.example/${i}`, `doc-${i}`, i);
    }
    expect(tab.previous.map((p) => p.topDoc)).toEqual([
      'doc-7',
      'doc-6',
      'doc-5',
      'doc-4',
      'doc-3',
      'doc-2',
    ]);
    expect(showDocument(tab, 7, 'https://a.example/3', 'doc-3', 100).startedAt).toBe(3);

    // What the background stores and reads back after a restart.
    const stored = JSON.parse(JSON.stringify(previousToStore(tab))) as unknown;
    const restarted: TabPages = { current: undefined, previous: restorePrevious(stored) };
    expect(restarted.previous.map((p) => p.topDoc)).toEqual(tab.previous.map((p) => p.topDoc));
    expect(restorePrevious([{ v: 0 }, 'x'])).toEqual([]);
    expect(restorePrevious(undefined)).toEqual([]);

    // Storage keeps the newest pages that fit.
    const one = JSON.stringify(toStored(tab.previous[0] as (typeof tab.previous)[number])).length;
    expect(previousToStore(tab, one + 1).map((p) => p.topDoc)).toEqual([tab.previous[0]?.topDoc]);
    expect(previousToStore(tab, 10)).toEqual([]);
  });

  it('does not start a second page for a document that is already shown', () => {
    const tab: TabPages = { current: undefined, previous: [] };
    const shown = showDocument(tab, 7, 'https://a.example/', 'doc-a', 1000);
    expect(startDocument(tab, 7, 'https://a.example/', 'doc-a', 2000)).toBe(shown);
    expect(tab.previous).toEqual([]);
  });

  it('finds the kept page a restored frame belongs to', () => {
    const tab: TabPages = { current: undefined, previous: [] };
    const a = startDocument(tab, 7, 'https://a.example/', 'doc-a', 1000);
    registerFrame(a, 'frame-of-a');
    startDocument(tab, 7, 'https://b.example/', 'doc-b', 2000);
    expect(previousPageOfFrame(tab, 'frame-of-a')).toBe(a);
    expect(previousPageOfFrame(tab, 'frame-of-nobody')).toBeUndefined();
  });

  // Review finding extension-docs-r2-4: the last batch of a page being left arrives late.
  it('places a late batch of the page being left on that kept page', () => {
    const tab: TabPages = { current: undefined, previous: [] };
    const a = startDocument(tab, 7, 'https://a.example/', 'doc-a', 1000);
    registerFrame(a, 'frame-of-a');
    const b = startDocument(tab, 7, 'https://b.example/', 'doc-b', 2000);
    const late = batch([event('canvas.readback', {})]);
    for (const source of [
      { relayDocId: 'doc-a', top: true },
      { relayDocId: 'frame-of-a', top: false },
    ]) {
      expect(addBatch(b, late, source)).toBe(false);
      const kept = previousPageOf(tab, source);
      expect(kept).toBe(a);
      expect(kept && addBatch(kept, late, source)).toBe(true);
    }
    expect(a.events).toHaveLength(2);
    expect(b.events).toEqual([]);
    expect(previousPageOf(tab, { relayDocId: 'doc-b', top: true })).toBeUndefined();
  });

  it('takes an active top-level document that reports for the one shown', () => {
    const tab: TabPages = { current: undefined, previous: [] };
    const from = (relayDocId: string, lifecycle?: string, isTop = true) =>
      showsUnannouncedDocument(tab, { relayDocId, top: isTop, lifecycle });
    // No page yet (the background started after the page did): any top-level document will do,
    // unless the browser says it is not the one shown.
    expect(from('doc-a')).toBe(true);
    expect(from('doc-a', 'active')).toBe(true);
    expect(from('doc-a', 'pending_deletion')).toBe(false);
    expect(from('doc-a', 'cached')).toBe(false);
    expect(from('frame', 'active', false)).toBe(false);

    startDocument(tab, 7, 'https://a.example/', 'doc-a', 1000);
    startDocument(tab, 7, 'https://b.example/', 'doc-b', 2000);
    expect(from('doc-b', 'active')).toBe(false);
    // A is active again (restored from the cache) although nothing announced it.
    expect(from('doc-a', 'active')).toBe(true);
    // The last batch of a page being left, and browsers that tell no lifecycle, prove nothing.
    expect(from('doc-a', 'pending_deletion')).toBe(false);
    expect(from('doc-a', 'cached')).toBe(false);
    expect(from('doc-a')).toBe(false);
    expect(from('frame-of-a', 'active', false)).toBe(false);
  });
});

describe('pages in session storage across tabs (review finding extension-docs-r3-4)', () => {
  it("makes room for a tab by removing other tabs' kept pages, least recently stored first", () => {
    const others = [
      { tabId: 1, chars: 500_000, at: 300 },
      { tabId: 2, chars: 500_000, at: 100 },
      { tabId: 3, chars: 500_000, at: 200 },
    ];
    expect(budgetStoredPrevious(others, [200_000, 150_000])).toEqual({ evict: [2], keep: 2 });
    expect(budgetStoredPrevious(others.slice(0, 1), [200_000])).toEqual({ evict: [], keep: 1 });
    // When even all of them is not enough, the tab keeps its newest pages only.
    expect(budgetStoredPrevious(others, [1_000_000, 450_000, 250_000])).toEqual({
      evict: [2, 3, 1],
      keep: 2,
    });
    expect(budgetStoredPrevious([], [MAX_STORED_PREVIOUS_TOTAL_CHARS + 1])).toEqual({
      evict: [],
      keep: 0,
    });
  });

  it('reads back only valid entries of the stored index', () => {
    expect(restoreStoredPrevious([{ tabId: 1, chars: 2, at: 3 }, { tabId: '1' }, null, 4])).toEqual(
      [{ tabId: 1, chars: 2, at: 3 }],
    );
    expect(restoreStoredPrevious(undefined)).toEqual([]);
  });
});

describe('who sent a batch (review finding extension-docs-r3-3)', () => {
  it('takes a top-level document being left for one, whatever frame id Chromium gives it', () => {
    const tab: TabPages = { current: undefined, previous: [] };
    const a = startDocument(tab, 7, 'https://a.example/', 'doc-a', 1000);
    adoptDocument(a, 'browser-doc-a', true);
    registerFrame(a, 'frame-of-a', 'browser-frame-of-a');
    const b = startDocument(tab, 7, 'https://b.example/', 'doc-b', 2000);
    adoptDocument(b, 'browser-doc-b', true);
    // A's last batch, sent during pagehide: Chromium reports its frame tree node id, not 0.
    for (const lifecycle of ['pending_deletion', 'cached']) {
      const source = batchSource(
        tab,
        { frameId: 41, documentId: 'browser-doc-a', lifecycle },
        'doc-a',
      );
      expect(source.top, lifecycle).toBe(true);
      expect(addBatch(b, batch([event('canvas.readback', {})]), source)).toBe(false);
      expect(previousPageOf(tab, source)).toBe(a);
    }
    // Frames, fenced frames and documents it does not know stay what their frame id says.
    expect(
      batchSource(
        tab,
        { frameId: 41, documentId: 'browser-frame-of-a', lifecycle: 'pending_deletion' },
        'frame-of-a',
      ).top,
    ).toBe(false);
    expect(
      batchSource(tab, { frameId: 41, documentId: 'browser-doc-a', lifecycle: 'active' }, 'x').top,
    ).toBe(false);
    expect(batchSource(tab, { frameId: 0 }, 'doc-b').top).toBe(true);
    expect(batchSource(tab, { frameId: 3 }, 'frame').top).toBe(false);
  });
});
