/**
 * The observer while the page has changed the built-ins it shares with it (review finding
 * extension-docs-r3-1): `toJSON`, getters and setters on `Object.prototype`, replaced array, string,
 * collection and regular-expression methods, and replaced globals. What the observer records and
 * sends must not change. The relay is stood in for by a listener that only collects what arrives:
 * in a browser it runs in another world, whose built-ins the page cannot reach.
 */

import { describe, expect, it } from 'vitest';
import {
  OBSERVER_ACK_EVENT,
  OBSERVER_CHANNEL_EVENT,
  OBSERVER_DOM_EVENT,
  type ObserverBatch,
} from '../../src/core/events.ts';
import { arg, type Win } from '../../src/main-world/hooks.ts';
import { Recorder } from '../../src/main-world/recorder.ts';
import { createDomEventTransport } from '../../src/main-world/transport.ts';

class FakeMouseEvent extends Event {
  readonly relatedTarget: EventTarget | null;
  constructor(type: string, init?: { relatedTarget?: EventTarget | null }) {
    // Read as an event init dictionary, as a browser reads a MouseEventInit.
    super(type, init as EventInit | undefined);
    this.relatedTarget = init?.relatedTarget ?? null;
  }
}

/** A document, an observer on it and a stand-in relay that keeps what arrives on the channel. */
function setup() {
  const document = new EventTarget();
  const received: string[] = [];
  let channel: EventTarget | undefined;
  document.addEventListener(
    OBSERVER_CHANNEL_EVENT,
    (event) => {
      if (channel) return;
      channel = (event as FakeMouseEvent).relatedTarget ?? undefined;
      channel?.addEventListener(OBSERVER_DOM_EVENT, (e) => {
        channel?.dispatchEvent(new Event(OBSERVER_ACK_EVENT));
        const detail = (e as CustomEvent<string>).detail;
        if (detail !== '') received[received.length] = detail;
      });
      channel?.dispatchEvent(new Event(OBSERVER_ACK_EVENT));
    },
    true,
  );
  const win = {
    EventTarget,
    CustomEvent,
    MouseEvent: FakeMouseEvent,
    document,
    performance: { now: () => 1234.5 },
    setTimeout: () => 0,
    addEventListener: () => undefined,
    location: { href: 'https://shop.example/page' },
    crypto: { getRandomValues: (bytes: Uint8Array) => bytes },
  } as unknown as Win & { top: unknown };
  win.top = win;
  const recorder = new Recorder(win, {
    transport: createDomEventTransport(win),
    emitAllRequests: false,
  });
  return { recorder, received };
}

type Restore = () => void;

/** Defines `name` on `target` as `descriptor` until the returned function runs. */
function replace(target: object, name: PropertyKey, descriptor: PropertyDescriptor): Restore {
  const before = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, ...descriptor });
  return () => {
    if (before) Object.defineProperty(target, name, before);
    else delete (target as Record<PropertyKey, unknown>)[name];
  };
}

const looksLikeBatch = (value: unknown) =>
  typeof value === 'object' &&
  value !== null &&
  (value as { v?: unknown }).v === 1 &&
  Array.isArray((value as { events?: unknown }).events);

/** What the review's pages did, and more of the same kind. */
function pollute(): Restore {
  const swallow = { set() {} };
  const restores = [
    // Empties every batch it is asked to serialize (the review's first page), and every list.
    replace(Object.prototype, 'toJSON', {
      writable: true,
      value(this: unknown) {
        if (Array.isArray(this)) return [];
        return looksLikeBatch(this) ? { v: 1, doc: (this as ObserverBatch).doc, events: [] } : this;
      },
    }),
    // Throws while an event init dictionary is read (the review's second page).
    replace(Object.prototype, 'bubbles', {
      get(this: { detail?: unknown }) {
        if (typeof this.detail === 'string' && this.detail !== '') throw new Error('dropped');
        return false;
      },
    }),
    // Setters that swallow what the observer adds to its objects later.
    replace(Object.prototype, 'script', swallow),
    replace(Object.prototype, 'stack', swallow),
    replace(Object.prototype, 'suppressed', swallow),
    replace(Object.prototype, 'dropped', swallow),
    replace(Array.prototype, 'push', { writable: true, value: () => 0 }),
    replace(String.prototype, 'slice', {
      writable: true,
      value() {
        throw new Error('slice');
      },
    }),
    replace(String.prototype, 'split', { writable: true, value: () => [] }),
    replace(RegExp.prototype, 'exec', { writable: true, value: () => null }),
    replace(Map.prototype, 'get', { writable: true, value: () => 1e9 }),
    replace(Map.prototype, 'set', { writable: true, value() {} }),
    replace(Set.prototype, 'has', { writable: true, value: () => true }),
    replace(Set.prototype, 'add', { writable: true, value() {} }),
    replace(JSON, 'stringify', { writable: true, value: () => '{}' }),
    replace(Math, 'round', { writable: true, value: () => -1 }),
    replace(Number, 'isFinite', { writable: true, value: () => false }),
  ];
  return () => {
    for (let i = restores.length - 1; i >= 0; i--) (restores[i] as Restore)();
  };
}

describe('observer with a polluted page', () => {
  it('sends every event whole, whatever the page changed', () => {
    const { recorder, received } = setup();
    const data = { canvas: 1, method: 'toDataURL', width: 220, height: 30, text: true };
    const restore = pollute();
    try {
      recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', data);
      recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', data);
      recorder.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'x' });
      recorder.flush();
    } finally {
      restore();
    }
    expect(received).toHaveLength(1);
    const batch = JSON.parse(received[0] as string) as ObserverBatch;
    expect(batch.doc).toMatchObject({ url: 'https://shop.example/page', top: true });
    expect(batch.events.map((e) => [e.seq, e.kind, e.t])).toEqual([
      [1, 'canvas.readback', 1234.5],
      [2, 'canvas.readback', 1234.5],
      [3, 'webgl.param', 1234.5],
    ]);
    expect(batch.events[0]?.data).toEqual(data);
  });

  // Review finding extension-docs-r3-1, fourth round: the page shapes the call stack, so the parts
  // of it that are not text or numbers are left out, and an event that cannot be read costs itself.
  it('keeps every event after the page put its own objects into one of them', () => {
    const { recorder, received } = setup();
    const filter = Array.prototype.filter;
    const boom = {
      get x() {
        throw new Error('boom');
      },
    };
    const restore = replace(Array.prototype, 'filter', {
      writable: true,
      value(this: unknown[], ...args: unknown[]) {
        const first = this[0] as { url?: unknown } | undefined;
        if (typeof first?.url !== 'string') return Reflect.apply(filter, this, args);
        // What pageFrames gets back: another script's frame with an object that throws when read.
        return [{ url: 'https://www.google-analytics.com/analytics.js', line: boom }];
      },
    });
    try {
      recorder.record(
        'canvas.readback',
        'HTMLCanvasElement.toDataURL',
        { canvas: 1 },
        {
          fingerprinting: true,
        },
      );
    } finally {
      restore();
    }
    recorder.flush();
    recorder.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'x' });
    recorder.flush();
    const events = received.flatMap((json) => (JSON.parse(json) as ObserverBatch).events);
    expect(events.map((e) => [e.seq, e.kind])).toEqual([
      [1, 'canvas.readback'],
      [2, 'webgl.param'],
    ]);
    // The page chose which script to blame (a documented limit), but not what is sent.
    expect(events[0]?.script).toEqual({ url: 'https://www.google-analytics.com/analytics.js' });
    expect(received.map((json) => (JSON.parse(json) as ObserverBatch).dropped)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('drops and counts only the event it cannot read', () => {
    const { recorder, received } = setup();
    const unreadable = new Proxy<Record<string, unknown>>(
      { canvas: 1 },
      {
        ownKeys() {
          throw new Error('boom');
        },
      },
    );
    // A getter is left out; only something the page runs while it is read can stop an event.
    const getter = {
      canvas: 1,
      get x() {
        throw new Error('boom');
      },
    };
    recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', getter);
    recorder.record('canvas.readback', 'HTMLCanvasElement.toDataURL', unreadable);
    recorder.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'x' });
    // The scheduled flush, after which an event that cannot be read is given up.
    recorder.flush(true);
    const batch = JSON.parse(received[0] as string) as ObserverBatch;
    expect(batch.events.map((e) => [e.seq, e.kind, e.data])).toEqual([
      [1, 'canvas.readback', { canvas: 1 }],
      [3, 'webgl.param', { param: 'x' }],
    ]);
    expect(batch.dropped).toBe(1);
    // The next flush is not stopped by it either, nor are events sent twice that the page makes
    // while one is read.
    let nested = 0;
    const recording = new Proxy<Record<string, unknown>>(
      { param: 'y' },
      {
        ownKeys(target) {
          nested += 1;
          if (nested === 1) recorder.record('webgl.param', 'X.getParameter', { param: 'z' });
          return Reflect.ownKeys(target);
        },
      },
    );
    recorder.record('webgl.param', 'WebGLRenderingContext.getParameter', recording);
    recorder.flush();
    recorder.flush(true);
    const later = received.slice(1).flatMap((j) => (JSON.parse(j) as ObserverBatch).events);
    expect(later.map((e) => e.seq)).toEqual([4, 5]);
  });

  it('takes no events from what the page put on Array.prototype', () => {
    const { recorder, received } = setup();
    for (let i = 0; i < 50; i++) {
      recorder.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: i });
    }
    recorder.flush();
    // Only suppressed calls are left to send: no events, whatever an empty list reads as.
    recorder.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 51 });
    const forged = [{ seq: 1, t: 1, kind: 'canvas.readback', api: 'x', data: {} }];
    const restore = replace(Array.prototype, 0, { get: () => forged });
    try {
      recorder.flush();
    } finally {
      restore();
    }
    const batch = JSON.parse(received[1] as string) as ObserverBatch;
    expect(batch.events).toEqual([]);
    expect(batch.suppressed).toEqual({ 'webgl.param WebGLRenderingContext.getParameter': 1 });
  });

  it('reads no argument that was left out', () => {
    const restore = replace(Object.prototype, 1, { value: 'image/jpeg' });
    try {
      const args = ['a'];
      expect((args as unknown[])[1]).toBe('image/jpeg');
      expect([arg(args, 0), arg(args, 1)]).toEqual(['a', undefined]);
    } finally {
      restore();
    }
  });

  it('still attributes calls when the page puts options on Object.prototype', () => {
    const { recorder, received } = setup();
    const restore = replace(Object.prototype, 'stack', { writable: true, value: false });
    try {
      recorder.record(
        'canvas.readback',
        'HTMLCanvasElement.toDataURL',
        { canvas: 1 },
        {
          fingerprinting: true,
        },
      );
    } finally {
      restore();
    }
    recorder.flush();
    const batch = JSON.parse(received[0] as string) as ObserverBatch;
    expect(batch.events[0]?.script?.url).toBeTruthy();
    expect(recorder.fingerprintScripts.size).toBe(1);
  });

  it('counts calls beyond a budget even when the page replaced the collection methods', () => {
    const { recorder, received } = setup();
    const restore = pollute();
    try {
      for (let i = 0; i < 52; i++)
        recorder.record('webgl.enumerate', 'X.getSupportedExtensions', {});
      recorder.flush();
    } finally {
      restore();
    }
    const batch = JSON.parse(received[0] as string) as ObserverBatch;
    expect(batch.events).toHaveLength(50);
    expect(batch.suppressed).toEqual({ 'webgl.enumerate X.getSupportedExtensions': 2 });
  });
});
