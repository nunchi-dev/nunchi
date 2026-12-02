import { describe, expect, it } from 'vitest';
import type { ObserverBatch } from '../../src/core/events.ts';
import {
  addBatch,
  addEvents,
  badgeFor,
  MAX_PAGE_EVENTS,
  MAX_PREVIOUS_PAGES,
  newPage,
  pendingNotifications,
  registerFrame,
  restorePage,
  showDocument,
  startDocument,
  type TabPages,
  toView,
  WEB_REQUEST_DOC,
} from '../../src/extension/page-store.ts';
import { DOC, event, PAGE, silentGraph } from './builders.ts';

const batch = (events: ObserverBatch['events'], doc = DOC): ObserverBatch => ({
  v: 1,
  doc,
  events,
});
const top = { relayDocId: 'relay-1', top: true };
const hiddenAudio = () => [
  event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
  event('audio.graph', silentGraph('timer'), { t: 1100, script: null }),
];

describe('page store', () => {
  it('derives findings, badge and view from batches', () => {
    const state = newPage(7, PAGE, 'relay-1', 1000);
    expect(addBatch(state, batch(hiddenAudio()), top)).toBe(true);
    expect(state.findings.map((f) => f.id)).toEqual(['audio.hidden-context']);
    expect(badgeFor(state)).toEqual({ text: '1', color: '#B91C1C', count: 1 });
    const view = toView(state);
    expect(view.techniques).toEqual(['audio']);
    expect(Object.keys(view.evidence)).toEqual(['0', '1']);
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
});
