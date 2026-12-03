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
import { append, toJson } from './safe.ts';

/** Batches held until the relay has connected; beyond this size they are counted as lost. */
const MAX_PENDING_CHARS = 4_000_000;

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
 *   later batch and hello tries the channel again, so a live relay that missed one (a page can make
 *   one call fail by nesting it deep enough) takes the next and everything kept meanwhile. A relay
 *   that is really gone (the extension was reloaded) gets nothing more from this document.
 * - Batches are serialized by `toJson` and the event init dictionaries have no prototype, so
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
  let pending: string[] = [];
  let pendingChars = 0;

  /** Dispatches on the channel; true when a relay acknowledged it, which it does synchronously. */
  const reach = (detail: string): boolean => {
    acknowledged = false;
    dispatch(channel, new CustomEventCtor(OBSERVER_DOM_EVENT, bare({ detail })));
    return acknowledged;
  };
  const hold = (json: string): boolean => {
    if (pendingChars + json.length > MAX_PENDING_CHARS) return false;
    append(pending, json);
    pendingChars += json.length;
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
    while (i < held.length && reach(held[i] as string)) i += 1;
    for (; i < held.length; i++) hold(held[i] as string);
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
    send(batch) {
      arm();
      const json = toJson(batch);
      if (reach(json)) return true;
      return hold(json);
    },
  };
}

/** Radar transport: the Playwright binding the crawler exposes on every frame. */
export function createBindingTransport(win: Win): Transport {
  const lookup = () => (win as unknown as Record<string, unknown>)[RADAR_BINDING_NAME];
  const captured = lookup();
  return {
    send(batch) {
      const binding = typeof captured === 'function' ? captured : lookup();
      if (typeof binding !== 'function') return false;
      const pending = P.apply(binding, win, [toJson(batch)]);
      if (pending && typeof pending === 'object') {
        // The binding returns a promise; a closing page rejects it.
        P.apply(P.promiseThen, pending, [undefined, () => {}]);
      }
      return true;
    },
  };
}
