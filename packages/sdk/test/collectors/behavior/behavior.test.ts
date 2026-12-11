import { describe, expect, it } from 'vitest';
import {
  BehaviorRecorder,
  forgetRecorder,
  KEY_CLASSES,
  keyClass,
  RowBuffer,
  recorderFor,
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
  it('stores keystroke timing and classes, never key values', async () => {
    const target = scope();
    const recorder = new BehaviorRecorder(target, 0);
    recorder.start();
    fire(target, 'keydown', { timeStamp: 10, code: 'KeyS', key: 's', repeat: false, location: 0 });
    fire(target, 'keyup', { timeStamp: 80, code: 'KeyS', key: 's' });
    fire(target, 'compositionstart', { timeStamp: 100, data: '한' });
    recorder.stop();
    expect(recorder.keys.rows()).toEqual([
      [10, 0, 1, 0, 0, 0, 1],
      [80, 1, 1, 0, 0, 0, 1],
    ]);
    expect(JSON.stringify(recorder.keys.rows())).not.toMatch(/KeyS|"s"/);
    expect(recorder.composition.rows()).toEqual([[100, 0]]);
  });

  describe('key events and secret fields', () => {
    /** A key event as a window listener sees it: `target` retargeted, the real path given. */
    const key = (recorder: EventTarget, path: unknown[] | null, type = 'keydown') =>
      fire(recorder, type, {
        timeStamp: 1,
        code: 'KeyP',
        target: path?.[path.length - 1] ?? null,
        composedPath: path === null ? undefined : () => path,
      });
    const element = (tagName: string, props: Record<string, unknown> = {}) => ({
      tagName,
      nodeType: 1,
      shadowRoot: null,
      isContentEditable: false,
      getAttribute: (name: string) => (props.attributes as Record<string, string>)?.[name] ?? null,
      matches: () => false,
      ...props,
    });
    const recorded = (path: unknown[] | null): number => {
      const target = scope();
      const recorder = new BehaviorRecorder(target, 0);
      recorder.start();
      key(target, path);
      key(target, path, 'keyup');
      fire(target, 'compositionstart', {
        timeStamp: 2,
        composedPath: path === null ? undefined : () => path,
      });
      recorder.stop();
      const counted =
        (recorder.counts.keydown?.trusted ?? 0) + (recorder.counts.keyup?.trusted ?? 0);
      // Rows, counts and composition marks are kept or dropped together.
      expect(counted).toBe(recorder.keys.rows().length);
      expect(recorder.composition.rows().length * 2).toBe(recorder.keys.rows().length);
      return recorder.keys.rows().length;
    };

    it('records typing into known, ordinary fields', () => {
      expect(recorded([element('INPUT', { type: 'text' })])).toBe(2);
      expect(recorded([element('TEXTAREA')])).toBe(2);
      expect(recorded([element('BUTTON')])).toBe(2);
      // An editable element that cannot host a shadow root is the field itself.
      expect(recorded([element('TD', { isContentEditable: true })])).toBe(2);
      expect(recorded([element('BODY')])).toBe(2); // nothing focused
      expect(recorded([element('X-EDITOR', { shadowRoot: {} })])).toBe(2); // open root, host focused
    });

    it('ignores editable and prefixed elements that may hide a closed root', () => {
      // Review round 2 of sdk-engine-hw-storage-2: isContentEditable is inherited (inside an
      // editing host, or in designMode), an editable div can host a closed root itself, and a
      // prefixed tagName ("X:DIV") hid a shadow-capable element.
      expect(recorded([element('DIV', { isContentEditable: true })])).toBe(0);
      expect(recorded([element('X-PASSWORD-FIELD', { isContentEditable: true })])).toBe(0);
      expect(recorded([element('X:DIV', { localName: 'div' })])).toBe(0);
      expect(recorded([element('X:INPUT', { localName: 'input', type: 'password' })])).toBe(0);
    });

    it('ignores password fields in the light DOM and inside an open shadow root', () => {
      const password = element('INPUT', { type: 'password' });
      expect(recorded([password])).toBe(0);
      // The window listener sees target = host; the real target is first in the composed path.
      expect(recorded([password, {}, element('X-PASSWORD-FIELD', { shadowRoot: {} })])).toBe(0);
    });

    it('ignores one-time codes, new passwords and card fields by their autocomplete token', () => {
      for (const token of ['one-time-code', 'current-password', 'new-password', 'cc-number']) {
        const field = element('INPUT', { type: 'text', attributes: { autocomplete: token } });
        expect(recorded([field]), token).toBe(0);
      }
      const expiry = element('SELECT', { attributes: { autocomplete: 'billing CC-EXP-MONTH' } });
      expect(recorded([expiry])).toBe(0);
      const name = element('INPUT', { type: 'text', attributes: { autocomplete: 'given-name' } });
      expect(recorded([name])).toBe(2);
    });

    it('ignores events whose real target may be hidden in a closed shadow root', () => {
      expect(recorded([element('X-PASSWORD-FIELD')])).toBe(0); // custom element, root not visible
      expect(recorded([element('DIV')])).toBe(0); // a div can host a closed root too
      expect(recorded([element('BODY', { matches: () => true })])).toBe(0); // focus inside the body
      expect(recorded([element('BODY', { matches: undefined })])).toBe(0);
      expect(recorded(null)).toBe(0); // no composedPath: the target cannot be known
    });

    it('keeps a field secret after a show-password toggle', () => {
      const target = scope();
      const recorder = new BehaviorRecorder(target, 0);
      recorder.start();
      const field = element('INPUT', { type: 'password' }) as Record<string, unknown>;
      key(target, [field]);
      field.type = 'text';
      key(target, [field]);
      recorder.stop();
      expect(recorder.keys.rows()).toEqual([]);
      expect(recorder.counts.keydown).toBeUndefined();
    });

    it('keeps it secret for the next recorder of the page, too', () => {
      const target = scope();
      const field = element('INPUT', { type: 'password' }) as Record<string, unknown>;
      recorderFor(target);
      key(target, [field]);
      field.type = 'text';
      // The visitor takes back their consent, gives it again, and goes on typing the password.
      forgetRecorder(target);
      const next = recorderFor(target);
      key(target, [field]);
      key(target, [field], 'keyup');
      forgetRecorder(target);
      expect(next.keys.rows()).toEqual([]);
      expect(next.counts.keydown).toBeUndefined();
    });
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
