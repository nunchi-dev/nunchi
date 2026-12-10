/**
 * The observer's transport and the relay together, without a browser (review findings
 * extension-docs-2, second round, and extension-docs-r3-2): the page cannot obtain the channel,
 * `document.open()` cannot silence it, and a delivery the relay missed is made with the next one.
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
  RADAR_BINDING_NAME,
} from '../../src/core/events.ts';
import type { RelayMessage } from '../../src/extension/messages.ts';
import { startRelay } from '../../src/extension/relay-core.ts';
import type { Win } from '../../src/main-world/hooks.ts';
import type { Transport } from '../../src/main-world/recorder.ts';
import { createBindingTransport, createDomEventTransport } from '../../src/main-world/transport.ts';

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
    revive: (w: string) => dead.delete(w),
  };
}

function batch(seq: number): ObserverBatch {
  return {
    v: 1,
    doc: { id: '0123456789abcdef', url: 'https://shop.example/', top: true },
    events: [{ seq, t: 1, kind: 'canvas.readback', api: 'HTMLCanvasElement.toDataURL', data: {} }],
  };
}

/** Sends a batch as the recorder does: as JSON. */
function send(transport: Transport, value: ObserverBatch): boolean {
  return transport.send(JSON.stringify(value));
}

describe('observer transport and relay', () => {
  it('connects whichever of the two starts first and delivers what was sent before', () => {
    for (const relayFirst of [true, false]) {
      const dom = fakeDom();
      const relay = relayFirst ? dom.relay('relay') : undefined;
      const transport = dom.observer();
      // Before the relay exists the batch is kept.
      expect(send(transport, batch(1))).toBe(true);
      const late = relay ?? dom.relay('relay');
      expect(send(transport, batch(2))).toBe(true);
      expect(late.batches(), `relay first: ${relayFirst}`).toEqual([1, 2]);
    }
  });

  it('does not offer the channel to the page once a relay listens', () => {
    const dom = fakeDom();
    const relay = dom.relay('relay');
    const transport = dom.observer();
    expect(dom.steal()).toBeUndefined();
    send(transport, batch(1));
    expect(relay.batches()).toEqual([1]);
  });

  it('keeps delivering after document.open() and still gives the page nothing', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const relay = dom.relay('relay');
    // The relay's own listener on the document no longer hides offers after this.
    dom.documentOpen();
    expect(dom.steal()).toBeUndefined();
    send(transport, batch(1));
    // The transport listens for hellos again, and answers the page's with nothing.
    expect(dom.steal()).toBeUndefined();
    send(transport, batch(2));
    expect(relay.batches()).toEqual([1, 2]);
  });

  // Review finding extension-docs-r3-2: a page can make one ping or delivery go unanswered (by
  // nesting it deep enough), and an offer after that went to the page's window listener.
  it('takes up again with the same relay after a ping or delivery it did not answer', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const relay = dom.relay('relay');
    send(transport, batch(1));
    // The relay misses a ping and a batch, as at a depth where its listener is refused.
    dom.stop('relay');
    expect(dom.steal()).toBeUndefined();
    expect(send(transport, batch(2))).toBe(true);
    dom.revive('relay');
    // No offer for the page after a hello either: a ping, which the relay answers, and what was
    // kept goes out then.
    expect(dom.steal()).toBeUndefined();
    expect(relay.batches()).toEqual([1, 2]);
    send(transport, batch(3));
    expect(relay.batches()).toEqual([1, 2, 3]);
  });

  it('delivers what a missed delivery kept with the next batch, in order', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const relay = dom.relay('relay');
    dom.stop('relay');
    send(transport, batch(1));
    send(transport, batch(2));
    dom.revive('relay');
    send(transport, batch(3));
    expect(relay.batches()).toEqual([1, 2, 3]);
  });

  it('never offers the channel again once a relay took it, even when that relay is gone', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const first = dom.relay('first');
    send(transport, batch(1));
    dom.stop('first');
    expect(send(transport, batch(2))).toBe(true);
    // A relay that starts now (or a page that says hello as one) gets nothing: after the
    // handshake an offer would reach the page's own listeners first.
    const second = dom.relay('second');
    send(transport, batch(3));
    expect(dom.steal()).toBeUndefined();
    expect(first.batches()).toEqual([1]);
    expect(second.batches()).toEqual([]);
  });

  it('counts batches as lost once too much is waiting for a relay', () => {
    const dom = fakeDom();
    const transport = dom.observer();
    const large: ObserverBatch = batch(1);
    (large.events[0] as { data: Record<string, unknown> }).data = { text: 'x'.repeat(900_000) };
    const results = Array.from({ length: 6 }, () => send(transport, large));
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
    send(transport, batch(1));
    expect(relay.batches()).toEqual([1]);
  });
});

// Review findings extension-docs-r3-1 and -r5-2: what the page put on a shared prototype is not
// the transport's.
describe('Radar transport', () => {
  it('takes nothing from Object.prototype', () => {
    const polluted = Object.prototype as unknown as Record<string, unknown>;
    let called = 0;
    const call = () => {
      called += 1;
      throw new Error('the page');
    };
    polluted.retry = call;
    polluted.abandon = call;
    try {
      for (const raw of [true, false]) {
        const sent: string[] = [];
        const send = (json: string) => {
          sent.push(json);
        };
        const transport = createBindingTransport({
          [RADAR_BINDING_NAME]: send,
          ...(raw ? { __playwright__binding__: send } : {}),
        } as unknown as Win);
        expect(Object.getPrototypeOf(transport)).toBeNull();
        expect(transport.send('{}')).toBe(true);
        transport.retry();
        expect(sent).toHaveLength(1);
      }
    } finally {
      delete polluted.retry;
      delete polluted.abandon;
    }
    expect(called).toBe(0);
  });

  it('does not run a constructor getter of the page on the promise it gets', () => {
    const transport = createBindingTransport({
      [RADAR_BINDING_NAME]: () => Promise.resolve(),
    } as unknown as Win);
    const before = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor');
    let read = 0;
    Object.defineProperty(Promise.prototype, 'constructor', {
      configurable: true,
      get() {
        read += 1;
        throw new Error('the page');
      },
    });
    let sent = false;
    try {
      sent = transport.send('{}');
    } finally {
      Object.defineProperty(Promise.prototype, 'constructor', before as PropertyDescriptor);
    }
    expect([sent, read]).toEqual([true, 0]);
  });
});
