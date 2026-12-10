/**
 * The origin Chromium gives each reporting document (review findings radar-r6-3 and radar-r7-1),
 * read from the events of a DevTools session.
 */

import { RADAR_BINDING_NAME } from '@nunchi/extension/core';
import type { Frame, Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import { batchDocument, OriginTracker } from '../../src/origins.ts';

const ID = '0123456789abcdef';

/** A call of Playwright's binding as the observer makes it. */
const call = (id: string, name: string = RADAR_BINDING_NAME) =>
  `{"name":${JSON.stringify(name)},"seq":-1,"serializedArgs":[${JSON.stringify(
    `{"v":1,"doc":{"id":"${id}","url":"https://shop.example/","top":true},"events":[]}`,
  )}]}`;

function session() {
  const listeners = new Map<string, (event: never) => void>();
  const on = ((name: string, listener: (event: never) => void) => {
    listeners.set(name, listener);
  }) as never;
  const emit = (name: string, event: unknown) => listeners.get(name)?.(event as never);
  return {
    on,
    created: (id: number, origin: string) =>
      emit('Runtime.executionContextCreated', { context: { id, origin } }),
    gone: (executionContextId: number) =>
      emit('Runtime.executionContextDestroyed', { executionContextId }),
    cleared: () => emit('Runtime.executionContextsCleared', undefined),
    called: (executionContextId: number, payload: string, name = '__playwright__binding__') =>
      emit('Runtime.bindingCalled', { executionContextId, payload, name }),
  };
}

describe('OriginTracker', () => {
  it('gives a document the origin of the context its first batch came from', () => {
    const tracker = new OriginTracker();
    const s = session();
    tracker.listen(s);
    s.created(1, 'https://shop.example');
    s.created(2, 'https://ads.example');
    s.called(1, call(ID));
    // Another frame that claims the document.
    s.called(2, call(ID));
    expect(tracker.of(ID)).toBe('https://shop.example');
    s.called(2, call('1111111111111111'));
    expect(tracker.of('1111111111111111')).toBe('https://ads.example');
  });

  it('gives none to a document with an opaque origin, or whose context it does not know', () => {
    const tracker = new OriginTracker();
    const s = session();
    tracker.listen(s);
    s.created(1, '://');
    s.called(1, call(ID));
    s.called(7, call('1111111111111111'));
    s.created(2, 'https://shop.example');
    s.gone(2);
    s.called(2, call('2222222222222222'));
    s.created(3, 'https://shop.example');
    s.cleared();
    s.called(3, call('3333333333333333'));
    for (const n of ['1', '2', '3']) expect(tracker.of(n.repeat(16))).toBeUndefined();
    // An opaque one stays so, whoever claims it later.
    s.created(4, 'https://shop.example');
    s.called(4, call(ID));
    expect(tracker.of(ID)).toBeUndefined();
  });

  // Review finding radar-r8-3: each navigation of a frame opened another session.
  it('opens one session for each target, and another once that one closed', async () => {
    let opened = 0;
    let refuse = false;
    const closers: (() => void)[] = [];
    const context = {
      newCDPSession: async () => {
        if (refuse) throw new Error('This frame does not have a separate CDP session');
        opened += 1;
        return {
          on: (name: string, listener: () => void) => {
            if (name === 'close') closers.push(listener);
          },
          send: async () => {},
        };
      },
    };
    const page = { context: () => context } as unknown as Page;
    const frame = { page: () => page } as unknown as Frame;
    const tracker = new OriginTracker();
    await Promise.all([tracker.page(page), tracker.page(page)]);
    for (let i = 0; i < 5; i++) void tracker.frame(frame);
    await tracker.frame(frame);
    expect(opened).toBe(2);
    closers[1]?.();
    refuse = true;
    // Back in its page's process: nothing to attach to until it moves again.
    await tracker.frame(frame);
    expect(opened).toBe(2);
    refuse = false;
    await tracker.frame(frame);
    await tracker.frame(frame);
    expect(opened).toBe(3);
  });

  it('listens to the batches of the observer only', () => {
    expect(batchDocument(call(ID))).toBe(ID);
    for (const payload of [
      call(ID, 'other'),
      call('constructor'),
      call(`${ID}0`),
      ` ${call(ID)}`,
      '{"name":"x","seq":1,"serializedArgs":[]}',
      '',
    ]) {
      expect(batchDocument(payload), payload).toBeUndefined();
    }
    const tracker = new OriginTracker();
    const s = session();
    tracker.listen(s);
    s.created(1, 'https://shop.example');
    s.called(1, call(ID), 'another binding');
    expect(tracker.of(ID)).toBeUndefined();
  });
});
