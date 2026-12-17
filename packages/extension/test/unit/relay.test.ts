/**
 * The relay without a browser (review findings extension-docs-1, -2 and -5): the channel
 * handshake, holding a prerendering document's messages until activation, announcing a document
 * restored from the back/forward cache, and queueing instead of dropping above the rate limit.
 */

import { describe, expect, it } from 'vitest';
import {
  OBSERVER_ACK_EVENT,
  OBSERVER_CHANNEL_EVENT,
  OBSERVER_DOM_EVENT,
  OBSERVER_HELLO_EVENT,
} from '../../src/core/events.ts';
import type { RelayMessage } from '../../src/extension/messages.ts';
import {
  FRAME_ACTIVATION_DELAY_MS,
  MAX_MESSAGES_PER_SECOND,
  MAX_QUEUED_MESSAGES,
  startRelay,
} from '../../src/extension/relay-core.ts';

class FakeDocument extends EventTarget {
  prerendering = false;
}

type WindowListener = (event: Event) => void;

/** A window whose listeners a test can erase, as `document.open()` does. */
class FakeWindow {
  private listeners = new Map<string, Set<WindowListener>>();
  addEventListener(type: string, listener: WindowListener): void {
    const added = this.listeners.get(type) ?? new Set<WindowListener>();
    added.add(listener);
    this.listeners.set(type, added);
  }
  erase(): void {
    this.listeners.clear();
  }
  /** The activation of a prerendered document, which listeners added first hear first. */
  activated(): void {
    let stopped = false;
    const event = {
      type: 'prerenderingchange',
      isTrusted: true,
      stopImmediatePropagation: () => {
        stopped = true;
      },
    } as unknown as Event;
    for (const listener of this.listeners.get('prerenderingchange') ?? []) {
      if (!stopped) listener(event);
    }
  }
  /** `pageshow` as the browser fires it (`trusted`) or as a page script dispatches it. */
  pageshow(persisted: boolean, trusted = true): void {
    const event = { type: 'pageshow', persisted, isTrusted: trusted } as unknown as Event;
    for (const listener of this.listeners.get('pageshow') ?? []) listener(event);
  }
}

function setup(
  options: { prerendering?: boolean; top?: boolean; origin?: string; parentOrigin?: string } = {},
) {
  const document = new FakeDocument();
  document.prerendering = options.prerendering === true;
  const window = new FakeWindow();
  const posted: RelayMessage[] = [];
  const hello: string[] = [];
  document.addEventListener(OBSERVER_HELLO_EVENT, () => hello.push('hello'));
  let now = 0;
  let timers: { fn: () => void; at: number }[] = [];
  let replaced = () => {};
  const relay = startRelay(
    {
      window: window as unknown as Pick<EventTarget, 'addEventListener'>,
      document,
      location: { href: 'https://shop.example/' },
      ...(options.origin === undefined ? {} : { origin: () => options.origin }),
      ...(options.parentOrigin === undefined ? {} : { parentOrigin: () => options.parentOrigin }),
      Event,
      now: () => now,
      setTimeout: (fn, ms) => {
        timers.push({ fn, at: now + ms });
      },
      onDocumentReplaced: (callback) => {
        replaced = callback;
      },
    },
    { relayDocId: 'relay-1', top: options.top !== false, post: (m) => posted.push(m) },
  );
  const advance = (ms: number) => {
    now += ms;
    const due = timers.filter((t) => t.at <= now);
    timers = timers.filter((t) => t.at > now);
    for (const timer of due) timer.fn();
  };
  /** `document.open()`: the window's listeners go; `mutation` says whether content was replaced. */
  const documentOpen = (mutation = true) => {
    window.erase();
    if (mutation) replaced();
  };
  /** What the relay's mutation observer hears of, later than anything the page does at once. */
  const mutation = () => replaced();
  return { relay, document, window, posted, hello, advance, documentOpen, mutation };
}

/** The observer's side of the handshake: offers a channel, the way a MouseEvent would. */
function offerChannel(document: EventTarget): { channel: EventTarget; acks: number[] } {
  const channel = new EventTarget();
  const acks: number[] = [];
  channel.addEventListener(OBSERVER_ACK_EVENT, () => acks.push(1));
  const offer = new Event(OBSERVER_CHANNEL_EVENT);
  Object.defineProperty(offer, 'relatedTarget', { value: channel });
  document.dispatchEvent(offer);
  return { channel, acks };
}

const batchJson = (n = 1) =>
  JSON.stringify({
    v: 1,
    doc: { id: '0123456789abcdef', url: 'https://shop.example/', top: true },
    events: Array.from({ length: n }, (_, i) => ({
      seq: i + 1,
      t: 1,
      kind: 'canvas.readback',
      api: 'HTMLCanvasElement.toDataURL',
      data: {},
    })),
  });

const sendBatch = (channel: EventTarget, n = 1) =>
  channel.dispatchEvent(new CustomEvent(OBSERVER_DOM_EVENT, { detail: batchJson(n) }));

describe('relay', () => {
  // Issue #64: the background tells whose code a blank or srcdoc document holds by its origin,
  // which the relay reads in its own world and the page cannot change or put into a batch.
  it('sends the origin of its document with each batch, not one the batch claims', () => {
    const { document, posted } = setup({ origin: 'https://widget.example' });
    const { channel } = offerChannel(document);
    const forged = JSON.parse(batchJson()) as { doc: Record<string, unknown> };
    forged.doc.origin = 'https://shop.example';
    channel.dispatchEvent(new CustomEvent(OBSERVER_DOM_EVENT, { detail: JSON.stringify(forged) }));
    const sent = posted.filter((m) => m.type === 'nunchi:batch');
    expect(sent.map((m) => m.origin)).toEqual(['https://widget.example']);
    expect(sent[0]?.batch.doc).not.toHaveProperty('origin');
    // A relay that cannot read its origin sends none.
    const without = setup();
    sendBatch(offerChannel(without.document).channel);
    expect(without.posted.find((m) => m.type === 'nunchi:batch')).not.toHaveProperty('origin');
  });

  it('sends the origin of the frame that holds a sandboxed srcdoc document', () => {
    const { document, posted } = setup({ origin: 'null', parentOrigin: 'https://widget.example' });
    sendBatch(offerChannel(document).channel);
    const sent = posted.find((m) => m.type === 'nunchi:batch');
    expect(sent).toMatchObject({ origin: 'null', parentOrigin: 'https://widget.example' });
    const plain = setup({ origin: 'https://widget.example' });
    sendBatch(offerChannel(plain.document).channel);
    expect(plain.posted.find((m) => m.type === 'nunchi:batch')).not.toHaveProperty('parentOrigin');
  });

  it('connects through the channel the observer offers, not through the document', () => {
    const { document, posted, hello } = setup();
    expect(hello).toEqual(['hello']);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start']);
    const { channel, acks } = offerChannel(document);
    expect(acks).toEqual([1]);
    sendBatch(channel);
    // Every event on the channel is acknowledged, a ping without a batch too.
    channel.dispatchEvent(new CustomEvent(OBSERVER_DOM_EVENT, { detail: '' }));
    expect(acks).toEqual([1, 1, 1]);
    // Batches dispatched on the document itself are not read.
    document.dispatchEvent(new CustomEvent(OBSERVER_DOM_EVENT, { detail: batchJson() }));
    // Only the first offer counts.
    const second = offerChannel(document);
    sendBatch(second.channel);
    expect(second.acks).toEqual([]);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start', 'nunchi:batch']);
  });

  // Review finding extension-docs-r3-2: an observer that offers again (it had not heard from the
  // relay yet) must hear from it, or it would keep the channel on offer.
  it('acknowledges an offer of the channel it already holds, and no other', () => {
    const { document } = setup();
    const { channel, acks } = offerChannel(document);
    const offerAgain = (target: EventTarget) => {
      const offer = new Event(OBSERVER_CHANNEL_EVENT);
      Object.defineProperty(offer, 'relatedTarget', { value: target });
      document.dispatchEvent(offer);
    };
    offerAgain(channel);
    expect(acks).toEqual([1, 1]);
    const other = offerChannel(document);
    offerAgain(other.channel);
    expect(other.acks).toEqual([]);
  });

  it('hides channel offers from listeners added after it', () => {
    const { document } = setup();
    const seen: string[] = [];
    document.addEventListener(OBSERVER_CHANNEL_EVENT, () => seen.push('offer'), true);
    offerChannel(document);
    offerChannel(document);
    expect(seen).toEqual([]);
  });

  it('holds a prerendering document until it is activated', () => {
    const { document, window, posted } = setup({ prerendering: true });
    const { channel } = offerChannel(document);
    sendBatch(channel);
    expect(posted).toEqual([]);
    document.prerendering = false;
    window.activated();
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start', 'nunchi:batch']);
  });

  it('lets the frames of an activated page announce themselves after its top document', () => {
    const { document, window, posted, advance } = setup({ prerendering: true, top: false });
    document.prerendering = false;
    window.activated();
    expect(posted).toEqual([]);
    advance(FRAME_ACTIVATION_DELAY_MS);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start']);
  });

  // Review finding extension-docs-1, fourth round: the page keeps the activation from the relay.
  it('hears of the activation before any listener the page adds', () => {
    const { document, window, posted } = setup({ prerendering: true });
    window.addEventListener('prerenderingchange', (event) => event.stopImmediatePropagation());
    document.prerendering = false;
    window.activated();
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start']);
  });

  it('finds the document activated with the next message when the page stopped the event', () => {
    const { document, window, posted, documentOpen, mutation } = setup({ prerendering: true });
    const { channel } = offerChannel(document);
    // document.open() erases the relay's listener, and the page adds its own before the relay
    // hears that the document was replaced.
    documentOpen(false);
    window.addEventListener('prerenderingchange', (event) => event.stopImmediatePropagation());
    mutation();
    document.prerendering = false;
    window.activated();
    expect(posted).toEqual([]);
    // A ping of the observer.
    channel.dispatchEvent(new CustomEvent(OBSERVER_DOM_EVENT, { detail: '' }));
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start']);
    // The background's question or wake-up call, from another document.
    const other = setup({ prerendering: true });
    other.document.prerendering = false;
    other.relay.wake();
    expect(other.posted.map((m) => m.type)).toEqual(['nunchi:doc-start']);
  });

  it('announces a document shown again from the back/forward cache', () => {
    const { window, posted } = setup();
    window.pageshow(false);
    window.pageshow(true);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start', 'nunchi:doc-show']);
    expect(posted[1]).toMatchObject({ relayDocId: 'relay-1', top: true });
  });

  it('does not take a pageshow dispatched by the page for a restore', () => {
    const { window, posted } = setup();
    for (let i = 0; i < 300; i++) window.pageshow(true, false);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start']);
  });

  // Second round of extension-docs-1: document.open() erased the pageshow listener.
  it('still announces a restore after document.open() erased its listeners', () => {
    const { window, posted, documentOpen } = setup();
    documentOpen();
    window.pageshow(true);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start', 'nunchi:doc-show']);
  });

  it('adds its listeners again when the observer reports, even without a mutation', () => {
    const { document, window, posted, documentOpen } = setup();
    const { channel } = offerChannel(document);
    documentOpen(false);
    window.pageshow(true);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start']);
    sendBatch(channel);
    window.pageshow(true);
    expect(posted.map((m) => m.type)).toEqual([
      'nunchi:doc-start',
      'nunchi:batch',
      'nunchi:doc-show',
    ]);
  });

  it('announces a restored frame after its top-level document', () => {
    const { window, posted, advance } = setup({ top: false });
    window.pageshow(true);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start']);
    advance(FRAME_ACTIVATION_DELAY_MS);
    expect(posted.map((m) => m.type)).toEqual(['nunchi:doc-start', 'nunchi:doc-show']);
  });

  it('sends a restore ahead of waiting batches, even when the queue is full', () => {
    const { document, window, posted } = setup();
    const { channel } = offerChannel(document);
    for (let i = 0; i < MAX_QUEUED_MESSAGES + MAX_MESSAGES_PER_SECOND + 5; i++) sendBatch(channel);
    const before = posted.length;
    window.pageshow(true);
    window.pageshow(true);
    expect(posted.slice(before).map((m) => m.type)).toEqual(['nunchi:doc-show', 'nunchi:doc-show']);
  });

  it('queues messages above the rate limit and counts those that do not fit', () => {
    const { document, posted, advance } = setup();
    const { channel } = offerChannel(document);
    const total = MAX_QUEUED_MESSAGES + MAX_MESSAGES_PER_SECOND + 5;
    for (let i = 0; i < total; i++) sendBatch(channel, 2);
    expect(posted).toHaveLength(MAX_MESSAGES_PER_SECOND);
    for (let second = 0; second < 20; second++) advance(1000);
    const batches = posted.filter((m) => m.type === 'nunchi:batch');
    // The doc-start used one of the first second's messages; 5 batches did not fit the queue.
    expect(batches).toHaveLength(MAX_QUEUED_MESSAGES + MAX_MESSAGES_PER_SECOND - 1);
    const dropped = batches.reduce(
      (n, m) => n + (m.type === 'nunchi:batch' ? (m.batch.dropped ?? 0) : 0),
      0,
    );
    expect(dropped).toBe(6 * 2);
  });

  // Review finding extension-docs-r5-1: batches that carry only counts filled the queue, and those
  // with events were dropped.
  it('lets no batch without events take the place of one with events', () => {
    const { document, posted, advance } = setup();
    const { channel } = offerChannel(document);
    const sendCounts = () =>
      channel.dispatchEvent(
        new CustomEvent(OBSERVER_DOM_EVENT, {
          detail: JSON.stringify({
            v: 1,
            doc: { id: '0123456789abcdef', url: 'https://shop.example/', top: true },
            events: [],
            suppressed: { 'font.family x': 2 },
            dropped: 1,
          }),
        }),
      );
    const extra = 3 * MAX_QUEUED_MESSAGES;
    for (let i = 0; i < extra; i++) sendCounts();
    for (let i = 0; i < MAX_QUEUED_MESSAGES; i++) sendBatch(channel);
    for (let i = 0; i < extra; i++) sendCounts();
    for (let second = 0; second < 20; second++) advance(1000);
    const batches = posted.flatMap((m) => (m.type === 'nunchi:batch' ? [m.batch] : []));
    expect(batches.reduce((n, b) => n + b.events.length, 0)).toBe(MAX_QUEUED_MESSAGES);
    expect(batches.reduce((n, b) => n + (b.dropped ?? 0), 0)).toBe(2 * extra);
    expect(batches.reduce((n, b) => n + (b.suppressed?.['font.family x'] ?? 0), 0)).toBe(4 * extra);
    // Only the ones sent before anything waited went out on their own.
    expect(batches.filter((b) => b.events.length === 0).length).toBeLessThan(
      MAX_MESSAGES_PER_SECOND,
    );
  });
});
