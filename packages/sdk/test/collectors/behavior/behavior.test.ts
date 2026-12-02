import { describe, expect, it } from 'vitest';
import {
  BehaviorRecorder,
  KEY_CLASSES,
  keyClass,
  RowBuffer,
} from '../../../src/collectors/behavior/recorder.js';
import {
  keystrokeTimingCollector,
  pageActivityCollector,
  pointerDynamicsCollector,
  scrollCollector,
  touchCollector,
} from '../../../src/collectors/behavior/streams.js';
import { pointerCollector } from '../../../src/collectors/hardware/pointer.js';
import { BlobSink } from '../../../src/core/blobs.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

/** An EventTarget scope; events carry the properties a browser event would. */
function scope() {
  const target = new EventTarget() as EventTarget & Record<string, unknown>;
  target.navigator = { maxTouchPoints: 5 };
  target.PointerEvent = class {};
  return target;
}

function fire(target: EventTarget, type: string, props: Record<string, unknown> = {}) {
  const event = new Event(type);
  for (const [key, value] of Object.entries({ timeStamp: 0, ...props })) {
    Object.defineProperty(event, key, { value });
  }
  Object.defineProperty(event, 'isTrusted', { value: props.isTrusted ?? true });
  target.dispatchEvent(event);
}

function decodeRows(bytes: Uint8Array, columns: number): number[][] {
  const values = new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8);
  const rows: number[][] = [];
  for (let i = 0; i < values.length; i += columns) rows.push([...values.subarray(i, i + columns)]);
  return rows;
}

describe('key classes', () => {
  it('maps physical keys to coarse classes only', () => {
    const name = (code: string) => KEY_CLASSES[keyClass(code)];
    expect(name('KeyQ')).toBe('letter');
    expect(name('Digit7')).toBe('digit');
    expect(name('Numpad3')).toBe('digit');
    expect(name('Space')).toBe('space');
    expect(name('ShiftLeft')).toBe('modifier');
    expect(name('ArrowUp')).toBe('navigation');
    expect(name('F12')).toBe('function');
    expect(name('Semicolon')).toBe('punctuation');
    expect(name('Lang1')).toBe('ime');
    expect(name('')).toBe('unidentified');
    expect(name('MediaPlayPause')).toBe('other');
  });
});

describe('RowBuffer', () => {
  it('keeps a rolling window and counts what it dropped', () => {
    const buffer = new RowBuffer(2);
    buffer.push([1]);
    buffer.push([2]);
    buffer.push([3]);
    expect(buffer.rows()).toEqual([[2], [3]]);
    expect(buffer.dropped).toBe(1);
    expect(decodeRows(buffer.pack(1), 1)).toEqual([[2], [3]]);
  });
});

describe('behaviour recorder and collectors', () => {
  it('stores keystroke timing and classes, never key values, and skips password fields', async () => {
    const target = scope();
    const recorder = new BehaviorRecorder(target, 0);
    recorder.start();
    fire(target, 'keydown', { timeStamp: 10, code: 'KeyS', key: 's', repeat: false, location: 0 });
    fire(target, 'keyup', { timeStamp: 80, code: 'KeyS', key: 's' });
    fire(target, 'keydown', {
      timeStamp: 90,
      code: 'KeyP',
      key: 'p',
      target: { tagName: 'INPUT', type: 'password' },
    });
    fire(target, 'compositionstart', { timeStamp: 100, data: '한' });
    recorder.stop();
    expect(recorder.keys.rows()).toEqual([
      [10, 0, 1, 0, 0, 0, 1],
      [80, 1, 1, 0, 0, 0, 1],
    ]);
    expect(JSON.stringify(recorder.keys.rows())).not.toMatch(/KeyS|"s"/);
    expect(recorder.composition.rows()).toEqual([[100, 0]]);
  });

  it('turns streams into blobs with summaries', async () => {
    const target = scope();
    const env = fakeEnvironment(target);
    for (const collector of [pointerDynamicsCollector, keystrokeTimingCollector]) {
      collector.observe?.(env);
    }
    fire(target, 'pointermove', {
      timeStamp: 5,
      pointerType: 'mouse',
      clientX: 10,
      clientY: 20,
      getCoalescedEvents: () => [{ timeStamp: 4 }, { timeStamp: 5 }],
    });
    fire(target, 'pointerdown', {
      timeStamp: 9,
      pointerType: 'mouse',
      pressure: 0.5,
      isTrusted: false,
    });
    fire(target, 'wheel', { timeStamp: 12, deltaY: 100, deltaMode: 0 });
    fire(target, 'wheel', { timeStamp: 13, deltaY: 3.5, deltaMode: 0 });
    fire(target, 'touchstart', {
      timeStamp: 20,
      touches: [{}],
      changedTouches: [{ clientX: 1, clientY: 2, radiusX: 11, radiusY: 12, force: 0.3 }],
    });
    fire(target, 'focus', { timeStamp: 30, target });
    const sink = new BlobSink();
    const ctx = fakeContext(target, { blobs: sink, consentTier: 'T2' });
    const pointer = await pointerDynamicsCollector.collect(ctx);
    expect(pointer).toMatchObject({ rows: 2, dropped: 0, untrusted: 1 });
    expect(pointer.byType).toMatchObject({ pointermove: 1, pointerdown: 1 });
    const rows = decodeRows(
      sink.get(pointer.events as string)?.data as Uint8Array,
      pointer.columns.length,
    );
    expect(rows[0]?.slice(0, 4)).toEqual([5, 0, 10, 20]);
    const scroll = await scrollCollector.collect(ctx);
    expect(scroll.distinctDeltaY).toEqual([3.5, 100]);
    const touch = await touchCollector.collect(ctx);
    expect(touch).toMatchObject({ rows: 1, maxTouches: 1 });
    const activity = await pageActivityCollector.collect(ctx);
    expect(activity.firstInteractionType).toBe('wheel');
    expect(activity.focusChanges).toEqual([[30, 1]]);
    expect(activity.eventCounts.pointerdown).toEqual({ trusted: 0, untrusted: 1 });
    const hw = await pointerCollector.collect(ctx);
    expect(hw).toMatchObject({ maxTouchPoints: 5, pressureValues: [0.5] }); // missing pressure is NaN, left out
    expect(hw.coalescedIntervalsMs).toEqual([1]);
  });

  it('reports empty streams without a blob', async () => {
    const target = scope();
    const raw = await keystrokeTimingCollector.collect(fakeContext(target));
    expect(raw).toMatchObject({ rows: 0, events: null, keydowns: 0 });
  });
});
