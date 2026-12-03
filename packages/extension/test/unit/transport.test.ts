/**
 * The observer's transport and the relay together, without a browser (review finding
 * extension-docs-2, second round): the page cannot obtain the channel, `document.open()` cannot
 * silence it, and a relay that replaces a dead one receives what was kept for it.
 *
 * The fake DOM keeps listeners per "world" (observer, relay, page), so a test can erase what
 * `document.open()` erases and stop a relay the way a reloaded extension stops its content script.
 */

import { describe, expect, it } from 'vitest';
import {
  OBSERVER_ACK_EVENT,
  OBSERVER_CHANNEL_EVENT,
  OBSERVER_DOM_EVENT,
  OBSERVER_HELLO_EVENT,
  type ObserverBatch,
} from '../../src/core/events.ts';
import type { RelayMessage } from '../../src/extension/messages.ts';
import { startRelay } from '../../src/extension/relay-core.ts';
import type { Win } from '../../src/main-world/hooks.ts';
import { createDomEventTransport } from '../../src/main-world/transport.ts';

type Listener = (event: Event) => void;

function fakeDom() {
  let actor = 'page';
  const dead = new Set<string>();
  const registry = new Map<EventTarget, Map<string, Map<Listener, Listener>>>();

  /** Runs `fn` as code of one world: listeners it adds belong to that world. */
  const as = <T>(world: string, fn: () => T): T => {
    const previous = actor;
    actor = world;
    try {
      return fn();
    } finally {
      actor = previous;
    }
  };

  class Target extends EventTarget {
    // Own methods of the prototype, as in a browser, where the observer reads them from.
    override dispatchEvent(event: Event): boolean {
      return super.dispatchEvent(event);
    }
    override addEventListener(type: string, listener: Listener | null, capture?: unknown): void {
      if (!listener) return;
      const key = `${type}|${capture === true}`;
      const byKey = registry.get(this) ?? new Map<string, Map<Listener, Listener>>();
      registry.set(this, byKey);
      const added = byKey.get(key) ?? new Map<Listener, Listener>();
      byKey.set(key, added);
      if (added.has(listener)) return;
      const owner = actor;
      const wrapped: Listener = (event) => {
        if (!dead.has(owner)) as(owner, () => listener(event));
      };
      added.set(listener, wrapped);
      super.addEventListener(type, wrapped, capture === true);
    }
  }

  class FakeMouseEvent extends Event {
    readonly relatedTarget: EventTarget | null;
    constructor(type: string, init?: { relatedTarget?: EventTarget | null }) {
      super(type);
      this.relatedTarget = init?.relatedTarget ?? null;
    }
  }

  const document = new Target() as Target & { prerendering?: boolean };
  const window = new Target();
  const win = {
    EventTarget: Target,
    CustomEvent,
    MouseEvent: FakeMouseEvent,
    document,
  } as unknown as Win;

  /** What `document.open()` does to listeners: all of them go, on the document and its window. */
  const erase = (target: EventTarget) => {
    for (const [key, added] of registry.get(target) ?? []) {
      const [type, capture] = key.split('|') as [string, string];
      for (const wrapped of added.values()) {
        EventTarget.prototype.removeEventListener.call(target, type, wrapped, capture === 'true');
      }
    }
    registry.delete(target);
  };
  const documentOpen = (inDocument: EventTarget[] = []) => {
    for (const target of [document, window, ...inDocument]) erase(target);
  };

  const relay = (world: string) => {
    const posted: RelayMessage[] = [];
    as(world, () =>
      startRelay(
        {
          window,
          document,
          location: { href: 'https://shop.example/' },
          Event,
          now: () => 0,
          setTimeout: () => undefined,
        },
        { relayDocId: world, top: true, post: (message) => posted.push(message) },
      ),
    );
    return {
      posted,
      batches: () =>
        posted.flatMap((m) => (m.type === 'nunchi:batch' ? [m.batch.events[0]?.seq] : [])),
    };
  };
  const observer = () => as('observer', () => createDomEventTransport(win));

  /** The page's attempt to obtain the channel: ask for it and read the offer. */
  const steal = (): EventTarget | undefined => {
    let offered: EventTarget | undefined;
    const listener: Listener = (event) => {
      offered =
        (event as unknown as { relatedTarget: EventTarget | null }).relatedTarget ?? undefined;
    };
    document.addEventListener(OBSERVER_CHANNEL_EVENT, listener, true);
    document.dispatchEvent(new Event(OBSERVER_HELLO_EVENT));
    return offered;
  };

  return {
    document,
    window,
    relay,
    observer,
    steal,
    documentOpen,
    stop: (w: string) => dead.add(w),
  };
}

function batch(seq: number): ObserverBatch {
  return {
    v: 1,
    doc: { id: '0123456789abcdef', url: 'https://shop.example/', top: true },
    events: [{ seq, t: 1, kind: 'canvas.readback', api: 'HTMLCanvasElement.toDataURL', data: {} }],
  };
}

describe('observer transport and relay', () => {
  it('connects whichever of the two starts first and delivers what was sent before', () => {
    for (const relayFirst of [true, false]) {
      const dom = fakeDom();
      const relay = relayFirst ? dom.relay('relay') : undefined;
      const transport = dom.observer();
      // Before the relay exists the batch is kept.
      expect(transport.send(batch(1))).toBe(true);
      const late = relay ?? dom.relay('relay');
      expect(transport.send(batch(2))).toBe(true);
      expect(late.batches(), `relay first: ${relayFirst}`).toEqual([1, 2]);
    }
  });

  it('does not offer the channel to the page once a relay listens', () => {
    const dom = fakeDom();
    const relay = dom.relay('relay');
    const transport = dom.observer();
    expect(dom.steal()).toBeUndefined();
    transport.send(batch(1));
    expect(relay.batches()).toEqual([1]);
  });

  it('keeps delivering after document.open() and still gives the page nothing', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const relay = dom.relay('relay');
    // The relay's own listener on the document no longer hides offers after this.
    dom.documentOpen();
    expect(dom.steal()).toBeUndefined();
    transport.send(batch(1));
    // The transport listens for hellos again, and answers the page's with nothing.
    expect(dom.steal()).toBeUndefined();
    transport.send(batch(2));
    expect(relay.batches()).toEqual([1, 2]);
  });

  it('gives a new relay the channel and the batches the dead one never took', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const first = dom.relay('first');
    transport.send(batch(1));
    dom.stop('first');
    expect(transport.send(batch(2))).toBe(true);
    expect(transport.send(batch(3))).toBe(true);
    expect(first.batches()).toEqual([1]);
    const second = dom.relay('second');
    transport.send(batch(4));
    expect(second.batches()).toEqual([2, 3, 4]);
    expect(dom.steal()).toBeUndefined();
  });

  it('reconnects a new relay even when it says hello before anything was sent', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    dom.relay('first');
    dom.stop('first');
    const second = dom.relay('second');
    transport.send(batch(1));
    expect(second.batches()).toEqual([1]);
  });

  it('counts batches as lost once too much is waiting for a relay', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const large: ObserverBatch = batch(1);
    (large.events[0] as { data: Record<string, unknown> }).data = { text: 'x'.repeat(900_000) };
    const results = Array.from({ length: 6 }, () => transport.send(large));
    expect(results).toEqual([true, true, true, true, false, false]);
  });

  it('ignores acknowledgements and batches that are not on the channel', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const relay = dom.relay('relay');
    // The page knows the event names but has no channel to dispatch them on.
    dom.document.dispatchEvent(new Event(OBSERVER_ACK_EVENT));
    dom.document.dispatchEvent(
      new CustomEvent(OBSERVER_DOM_EVENT, { detail: JSON.stringify(batch(9)) }),
    );
    transport.send(batch(1));
    expect(relay.batches()).toEqual([1]);
  });
});
