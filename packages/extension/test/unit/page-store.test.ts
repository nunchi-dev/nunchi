import { describe, expect, it } from 'vitest';
import type { ObserverBatch } from '../../src/core/events.ts';
import {
  addBatch,
  addEvents,
  badgeFor,
  MAX_PAGE_EVENTS,
  newPage,
  pendingNotifications,
  restorePage,
  toView,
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
    // Frames keep reporting under their own relay ids.
    expect(
      addBatch(state, batch([event('font.local-access', {})]), { relayDocId: 'frame', top: false }),
    ).toBe(true);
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
    expect(restorePage({ v: 0 })).toBeUndefined();
    expect(restorePage(undefined)).toBeUndefined();
  });
});
