/**
 * The recorder's batches stay within the validator's limits (review finding extension-docs-5), its
 * pagehide flush is armed again after `document.open()` erased it (extension-docs-2), and an event
 * that cannot be read on the page's stack is tried again on its own (extension-docs-r5-3).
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
  } as unknown as Win & { top: unknown; parent: unknown };
  win.top = win;
  win.parent = win;
  return { win, timers, listeners, handlers };
}

function recorder(send: (batch: ObserverBatch) => boolean) {
  const fake = fakeWindow();
  const transport = {
    send: (json: string) => send(JSON.parse(json) as ObserverBatch),
    retry: () => {},
  };
  const rec = new Recorder(fake.win, { transport, emitAllRequests: true });
  return { rec, ...fake };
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

// Review finding extension-docs-r5-3: a page could throw away what it had made the observer record
// by forcing a flush where little of the call stack was left.
describe('an event that cannot be read', () => {
  function unreadable() {
    let broken = true;
    const data = new Proxy<Record<string, unknown>>(
      { canvas: 1 },
      {
        ownKeys(target) {
          if (broken) throw new RangeError('Maximum call stack size exceeded');
          return Reflect.ownKeys(target);
        },
      },
    );
    return {
      data,
      mend: () => {
        broken = false;
      },
    };
  }

  it('waits for the next scheduled flush, which sends it', () => {
    const sent: ObserverBatch[] = [];
    const { rec, timers } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    const event = unreadable();
    rec.record('canvas.readback', 'HTMLCanvasElement.toDataURL', event.data);
    for (let i = 0; i < 5; i++) rec.flush();
    expect(sent).toEqual([]);
    rec.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'x' });
    event.mend();
    timers.at(-1)?.();
    expect(sent.map((b) => [b.events.map((e) => e.seq), b.dropped])).toEqual([[[1, 2], undefined]]);
  });

  it('counts as lost once it failed in a scheduled flush too', () => {
    const sent: ObserverBatch[] = [];
    const { rec, timers } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    rec.record('canvas.readback', 'HTMLCanvasElement.toDataURL', unreadable().data);
    rec.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'x' });
    rec.flush();
    expect(sent.map((b) => [b.events.map((e) => e.seq), b.dropped])).toEqual([[[2], undefined]]);
    timers.at(-1)?.();
    expect(sent.slice(1).map((b) => [b.events.length, b.dropped])).toEqual([[0, 1]]);
    // And once only.
    rec.flush(true);
    expect(sent).toHaveLength(2);
  });

  it('is not lost with everything else when the call stack is really used up', () => {
    const sent: ObserverBatch[] = [];
    const { rec, timers } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    for (let i = 0; i < 30; i++) {
      rec.record('canvas.readback', 'HTMLCanvasElement.toDataURL', { canvas: i });
    }
    const dive = () => {
      try {
        dive();
      } catch {
        // The end of the stack; the flushes run on the way back.
      }
      try {
        rec.flush();
      } catch {
        // As in a hook.
      }
    };
    dive();
    for (const timer of timers.splice(0)) timer();
    const seqs = sent.flatMap((b) => b.events.map((e) => e.seq)).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });
});

// Review finding radar-r7-2: once the budget was spent, such calls were dropped without a count.
// Review finding extension-docs-r5-1, sixth round: each flush before document.open() added another
// chain of scheduled ones.
describe('scheduled flushes', () => {
  it('stay one at a time, whatever flushes in between', () => {
    const sent: ObserverBatch[] = [];
    const { rec, timers } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    let ran = 0;
    for (let i = 0; i < 40; i++) {
      rec.record('net.request', 'fetch', { url: `${i}` });
      rec.flush();
      rec.record('net.request', 'fetch', { url: `${i}b` });
      expect(timers.length - ran).toBe(1);
      if (i % 4 === 3) {
        timers[ran]?.();
        ran += 1;
      }
    }
    timers[ran]?.();
    expect(sent.flatMap((b) => b.events)).toHaveLength(80);
  });
});

describe('Recorder.recordIf', () => {
  it('gives the scripts of a document more room for fonts where each is reported', () => {
    for (const [everyScript, room] of [
      [false, 400],
      [true, 2000],
    ] as const) {
      let recorded = 0;
      const fake = fakeWindow();
      const transport = {
        send: (json: string) => {
          recorded += (JSON.parse(json) as ObserverBatch).events.length;
          return true;
        },
        retry: () => {},
      };
      const rec = new Recorder(fake.win, { transport, emitAllRequests: true, everyScript });
      for (let i = 0; i < 2100; i++) {
        rec.recordIf('font.family', 'X.measureText', { family: `f${i}` }, () => true);
        rec.record('webgl.param', 'X.getParameter', { param: i });
      }
      rec.flush();
      expect(recorded).toBe(room + 50);
    }
  });

  it('counts what it would have kept beyond the budget, and nothing else', () => {
    const sent: ObserverBatch[] = [];
    const { rec } = recorder((batch) => {
      sent.push(batch);
      return true;
    });
    for (let i = 0; i < 60; i++) {
      rec.recordIf('webgl.param', 'X.y', { i }, () => true);
      rec.recordIf('webgl.param', 'X.y', { i }, () => false);
    }
    rec.flush();
    expect(sent[0]?.events).toHaveLength(50);
    expect(sent[0]?.suppressed).toEqual({ 'webgl.param X.y': 10 });
  });
});

// Review finding extension-docs-r5-2: the page's `constructor` getter ran inside the observer.
describe('scheduling', () => {
  it('survives a page that puts a throwing constructor on Promise.prototype', () => {
    const fake = fakeWindow();
    const tasks: (() => void)[] = [];
    Object.assign(fake.win, {
      scheduler: {
        postTask: (fn: () => void) => {
          tasks.push(fn);
          return Promise.resolve();
        },
      },
    });
    const sent: ObserverBatch[] = [];
    const rec = new Recorder(fake.win, {
      transport: {
        send: (json) => sent.push(JSON.parse(json) as ObserverBatch) > 0,
        retry: () => {},
      },
      emitAllRequests: true,
    });
    const before = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    Object.defineProperty(Promise.prototype, 'constructor', {
      configurable: true,
      get() {
        throw new Error('the page');
      },
    });
    try {
      expect(() =>
        rec.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'x' }),
      ).not.toThrow();
      expect(() => rec.later(1000, () => {})).not.toThrow();
    } finally {
      Object.defineProperty(Promise.prototype, 'constructor', before as PropertyDescriptor);
    }
    expect(tasks).toHaveLength(2);
    tasks[0]?.();
    expect(sent.flatMap((b) => b.events)).toHaveLength(1);
  });

  it('schedules the next flush after one could not be scheduled', () => {
    const fake = fakeWindow();
    let refuse = true;
    const tasks: (() => void)[] = [];
    Object.assign(fake.win, {
      scheduler: {
        postTask: (fn: () => void) => {
          if (refuse) throw new RangeError('Maximum call stack size exceeded');
          tasks.push(fn);
        },
      },
    });
    const rec = new Recorder(fake.win, {
      transport: { send: () => true, retry: () => {} },
      emitAllRequests: true,
    });
    rec.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'x' });
    expect(tasks).toHaveLength(0);
    refuse = false;
    rec.record('webgl.param', 'WebGLRenderingContext.getParameter', { param: 'y' });
    expect(tasks).toHaveLength(1);
  });
});
