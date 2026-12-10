import {
  OBSERVER_ACK_EVENT,
  OBSERVER_CHANNEL_EVENT,
  OBSERVER_DOM_EVENT,
  OBSERVER_HELLO_EVENT,
  RADAR_BINDING_NAME,
} from '../core/events.ts';
import { bare, methodOf, protoOf, type Win } from './hooks.ts';
import { P } from './pristine.ts';
import type { Transport } from './recorder.ts';
import { append } from './safe.ts';

/** Batches held until the relay has connected; beyond this size they are counted as lost. */
const MAX_PENDING_CHARS = 4_000_000;

/** A batch, as JSON, and how many events it carries. */
interface Held {
  json: string;
  events: number;
}

/**
 * Extension transport. Batches travel as JSON strings in `CustomEvent`s dispatched on a channel:
 * an `EventTarget` created here, which the isolated-world relay obtains through a handshake on the
 * document (`OBSERVER_CHANNEL_EVENT`). Strings cross the world boundary unchanged in every browser.
 *
 * The page must not be able to read, forge or silence the batches:
 * - `document.open()`, also run implicitly by a late `document.write()`, erases every listener on
 *   the document, on its window and on the nodes in the document. The channel is not a node, so it
 *   can never be put there and its listeners stay.
 * - The channel is offered only until a relay takes it, which happens before any page script runs.
 *   Once a relay has acknowledged it, the channel is never offered again (review finding
 *   extension-docs-r3-2): a delivery or ping that nobody acknowledged keeps the batch, and every
 *   later batch, hello and flush tries the channel again, so a live relay that missed one (a page
 *   can make one call fail by nesting it deep enough) takes the next and everything kept
 *   meanwhile. A relay that is really gone (the extension was reloaded) gets nothing more from this
 *   document. What is still held when the document ends is lost, and counted (`abandon`).
 * - Batches are serialized by the recorder and the event init dictionaries have no prototype, so
 *   `toJSON`, getters or setters on `Object.prototype` never see or change them (review finding
 *   extension-docs-r3-1).
 */
export function createDomEventTransport(win: Win): Transport {
  const CustomEventCtor = win.CustomEvent;
  const MouseEventCtor = win.MouseEvent;
  const eventTarget = protoOf(win, 'EventTarget');
  const dispatch = methodOf(eventTarget, 'dispatchEvent');
  const listen = methodOf(eventTarget, 'addEventListener');
  const document = win.document;
  const channel = new win.EventTarget();
  /** A relay took the channel; from then on it is never offered. */
  let adopted = false;
  let acknowledged = false;
  let releasing = false;
  let pending: Held[] = [];
  let pendingChars = 0;

  /** Dispatches on the channel; true when a relay acknowledged it, which it does synchronously. */
  const reach = (detail: string): boolean => {
    acknowledged = false;
    dispatch(channel, new CustomEventCtor(OBSERVER_DOM_EVENT, bare({ detail })));
    return acknowledged;
  };
  const hold = (batch: Held): boolean => {
    if (pendingChars + batch.json.length > MAX_PENDING_CHARS) return false;
    append(pending, batch);
    pendingChars += batch.json.length;
    return true;
  };
  /** Sends what was kept, oldest first, for as long as the relay acknowledges. */
  const release = () => {
    if (releasing || pending.length === 0) return;
    releasing = true;
    const held = pending;
    pending = [];
    pendingChars = 0;
    let i = 0;
    while (i < held.length && reach((held[i] as Held).json)) i += 1;
    for (; i < held.length; i++) hold(held[i] as Held);
    releasing = false;
  };
  const offer = () => {
    dispatch(
      document,
      new MouseEventCtor(OBSERVER_CHANNEL_EVENT, bare({ relatedTarget: channel })),
    );
  };
  const onAck = () => {
    acknowledged = true;
    adopted = true;
    release();
  };
  const onHello = () => {
    // After the handshake a hello gets a ping on the channel, which only the relay listens to; the
    // relay's acknowledgement releases what was kept.
    if (adopted) reach('');
    else offer();
  };
  // `document.open()` erases this listener; adding the same listener again is a no-op otherwise.
  const arm = () => {
    listen(document, OBSERVER_HELLO_EVENT, onHello, true);
  };
  listen(channel, OBSERVER_ACK_EVENT, onAck, true);
  arm();
  // For a relay that started first. One that starts later says hello.
  offer();

  return {
    send(json, events) {
      arm();
      if (reach(json)) return true;
      return hold(bare({ json, events }));
    },
    retry() {
      // A ping: the relay's acknowledgement releases what is held.
      if (adopted && pending.length > 0) reach('');
    },
    abandon() {
      let events = 0;
      for (let i = 0; i < pending.length; i++) events += (pending[i] as Held).events;
      pending = [];
      pendingChars = 0;
      return events;
    },
  };
}

/** The raw binding (Chromium's `Runtime.addBinding`) behind every function Playwright exposes. */
const PLAYWRIGHT_BINDING = '__playwright__binding__';

/**
 * Radar transport: the Playwright binding the crawler exposes on every frame. Playwright's own
 * function for it serializes the call in the page, with the page's `JSON.stringify` and
 * `Map.prototype.get`: an `Array.prototype.toJSON` (older Prototype.js defines one) made
 * Playwright refuse every batch (review finding radar-r5-3). So the raw binding below it is
 * called with the message Playwright expects, written here. Its name is Playwright's own affair;
 * without it, the function is called.
 */
export function createBindingTransport(win: Win): Transport {
  const globals = win as unknown as Record<string, unknown>;
  const lookup = () => globals[RADAR_BINDING_NAME];
  const captured = lookup();
  const raw = globals[PLAYWRIGHT_BINDING];
  if (typeof captured === 'function' && typeof raw === 'function') {
    const name = P.stringify(RADAR_BINDING_NAME) as string;
    return {
      send(json) {
        // No call of Playwright's has this number: nobody waits for the answer.
        const call = `{"name":${name},"seq":-1,"serializedArgs":[${P.stringify(json) as string}]}`;
        P.apply(raw as (...args: unknown[]) => unknown, win, [call]);
        return true;
      },
    };
  }
  return {
    send(json) {
      const binding = typeof captured === 'function' ? captured : lookup();
      if (typeof binding !== 'function') return false;
      const pending = P.apply(binding, win, [json]);
      if (pending && typeof pending === 'object') {
        // The binding returns a promise; a closing page rejects it.
        P.apply(P.promiseThen, pending, [undefined, () => {}]);
      }
      return true;
    },
  };
}
