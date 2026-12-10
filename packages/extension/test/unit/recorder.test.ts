/**
 * The recorder's batches stay within the validator's limits (review finding extension-docs-5), its
 * pagehide flush is armed again after `document.open()` erased it (extension-docs-2), and what a
 * document that ends could not deliver is counted in the one that contains it (extension-docs-r3-2).
 */

import { describe, expect, it } from 'vitest';
import { BATCH_LIMITS, parseBatch } from '../../src/core/batch.ts';
import type { ObserverBatch } from '../../src/core/events.ts';
import type { Win } from '../../src/main-world/hooks.ts';
import { Recorder } from '../../src/main-world/recorder.ts';

function fakeWindow() {
  const timers: (() => void)[] = [];
  const listeners: string[] = [];
  /** The listener added last for each type, as the window would call it. */
  const handlers = new Map<string, (event: Event) => void>();
  const win = {
    performance: { now: () => 1 },
    setTimeout: (fn: () => void) => {
      timers.push(fn);
      return 0;
    },
    crypto: { getRandomValues: (bytes: Uint8Array) => bytes },
    addEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.push(type);
      handlers.set(type, listener);
    },
    location: { href: 'https://shop.example/' },
    PageTransitionEvent,
  } as unknown as Win & { top: unknown; parent: unknown };
  win.top = win;
  win.parent = win;
  return { win, timers, listeners, handlers };
}

function recorder(
  send: (batch: ObserverBatch) => boolean,
  options: { held?: number; parent?: object } = {},
) {
  const fake = fakeWindow();
  if (options.parent) (fake.win as unknown as { parent: unknown }).parent = options.parent;
  const transport = {
    send: (json: string) => send(JSON.parse(json) as ObserverBatch),
    abandon: () => options.held ?? 0,
  };
  const rec = new Recorder(fake.win, { transport, emitAllRequests: true });
  return { rec, ...fake };
}

/** A browser's pagehide event, of a document that ends or goes into the back/forward cache. */
class PageTransitionEvent {
  readonly type = 'pagehide';
  readonly isTrusted = true;
  readonly #persisted: boolean;
  constructor(persisted: boolean) {
    this.#persisted = persisted;
  }
  get persisted(): boolean {
    return this.#persisted;
  }
}

describe('Recorder.flush', () => {
  it('splits a large flush into batches the validator keeps whole', () => {
    const sent: ObserverBatch[] = [];
    const { rec } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    // 380 canvas and 200 element font probes, then other techniques, in one task.
    for (let i = 0; i < 380; i++) {
      rec.record('font.family', 'CanvasRenderingContext2D.measureText', { family: `f${i}` });
    }
    for (let i = 0; i < 200; i++)
      rec.record('font.family', 'HTMLElement.offsetWidth', { family: `f${i}` });
    rec.record('canvas.readback', 'HTMLCanvasElement.toDataURL', {
      canvas: 1,
      width: 220,
      height: 30,
    });
    rec.record('rtc.peer', 'RTCPeerConnection', { pc: 2, servers: ['stun:192.168.0.1:3478'] });
    rec.flush();
    expect(sent.length).toBe(2);
    expect(sent.every((b) => b.events.length <= BATCH_LIMITS.maxEventsPerBatch)).toBe(true);
    const parsed = sent.map((b) => parseBatch(JSON.stringify(b)));
    const kinds = parsed.flatMap((b) => b?.events.map((e) => e.kind) ?? []);
    expect(kinds).toHaveLength(582);
    expect(kinds.slice(-2)).toEqual(['canvas.readback', 'rtc.peer']);
    expect(parsed.every((b) => b?.dropped === undefined)).toBe(true);
  });

  it('keeps batches under the character limit and counts events too large to send', () => {
    const sent: ObserverBatch[] = [];
    const { rec } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    const long = 'x'.repeat(10_000);
    for (let i = 0; i < 150; i++) rec.record('net.request', 'fetch', { url: `${long}${i}` });
    rec.record('net.request', 'fetch', { url: 'y'.repeat(BATCH_LIMITS.maxEventDataChars + 1) });
    rec.flush();
    expect(sent.length).toBeGreaterThan(1);
    for (const batch of sent) {
      expect(JSON.stringify(batch).length).toBeLessThanOrEqual(BATCH_LIMITS.maxBatchChars);
    }
    expect(sent.reduce((n, b) => n + b.events.length, 0)).toBe(150);
    expect(sent[0]?.dropped).toBe(1);
  });

  it('counts the events of a batch that could not be sent in the next one', () => {
    let accept = false;
    const sent: ObserverBatch[] = [];
    const { rec } = recorder((batch) => {
      if (accept) sent.push(batch);
      return accept;
    });
    rec.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'VENDOR' });
    rec.flush();
    accept = true;
    rec.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'RENDERER' });
    rec.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.dropped).toBe(1);
  });

  it('arms the pagehide flush again on every flush', () => {
    const { rec, listeners } = recorder(() => true);
    expect(listeners).toEqual(['pagehide']);
    rec.flush();
    expect(listeners).toEqual(['pagehide', 'pagehide']);
  });

  // Third round of extension-docs-2: a frame reopened with document.open() lost its pagehide
  // flush until the next timed flush, so calls made just before it was removed were never sent.
  it("arms the pagehide flush again whenever it records, and flushes on the browser's pagehide", () => {
    const sent: ObserverBatch[] = [];
    const { rec, listeners, handlers, timers } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    rec.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
    rec.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 2 });
    expect(listeners).toEqual(['pagehide', 'pagehide', 'pagehide']);
    expect(timers).toHaveLength(1);
    const pagehide = handlers.get('pagehide');
    // One the page dispatches itself is not the document going away.
    pagehide?.({ type: 'pagehide', isTrusted: false } as unknown as Event);
    expect(sent).toEqual([]);
    pagehide?.({ type: 'pagehide', isTrusted: true } as unknown as Event);
    expect(sent.flatMap((b) => b.events.map((e) => e.seq))).toEqual([1, 2]);
  });
});

// Review finding extension-docs-r3-2, fourth round: a frame removed deep in a page's call stack
// could not reach its relay, and its last events were held by a document that no longer existed.
describe('what a document that ends could not deliver', () => {
  const ending = new PageTransitionEvent(false) as unknown as Event;
  const cached = new PageTransitionEvent(true) as unknown as Event;

  function parentWindow() {
    const losses: unknown[] = [];
    const parent = {};
    Object.defineProperty(parent, Symbol.for('nunchi.observer'), {
      value: (lost: unknown) => losses.push(lost),
    });
    return { parent, losses };
  }

  it('is counted by the observer of the document that contains it', () => {
    const { parent, losses } = parentWindow();
    const { rec, handlers } = recorder(() => true, { held: 3, parent });
    rec.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
    handlers.get('pagehide')?.(ending);
    expect(losses).toEqual([3]);
  });

  it('counts batches that could not even be held', () => {
    const { parent, losses } = parentWindow();
    const { rec, handlers } = recorder(() => false, { held: 2, parent });
    rec.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: 1 });
    handlers.get('pagehide')?.(ending);
    expect(losses).toEqual([3]);
  });

  it('stays with a document that goes into the back/forward cache', () => {
    const { parent, losses } = parentWindow();
    const { handlers } = recorder(() => true, { held: 3, parent });
    handlers.get('pagehide')?.(cached);
    expect(losses).toEqual([]);
  });

  it('is reported with the next batch of the document that counts it, up to a bound', () => {
    const sent: ObserverBatch[] = [];
    const { rec, timers } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    rec.adopt(7);
    // Not at once, where another document's removal may have called it deep in the stack.
    expect(sent).toEqual([]);
    timers[0]?.();
    expect(sent.map((b) => [b.events.length, b.dropped])).toEqual([[0, 7]]);
    // A page can call it too: it cannot raise the count without end.
    for (let i = 0; i < 30; i++) rec.adopt(1e9);
    rec.adopt('x');
    rec.flush();
    expect(sent.at(-1)?.dropped).toBe(100_000 - 7);
  });
});
