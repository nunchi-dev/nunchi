/**
 * The recorder's batches stay within the validator's limits (review finding extension-docs-5), and
 * its pagehide flush is armed again after `document.open()` erased it (extension-docs-2).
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
  } as unknown as Win & { top: unknown };
  win.top = win;
  return { win, timers, listeners, handlers };
}

function recorder(send: (batch: ObserverBatch) => boolean) {
  const fake = fakeWindow();
  const rec = new Recorder(fake.win, { transport: { send }, emitAllRequests: true });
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
