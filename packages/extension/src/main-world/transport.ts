import {
  OBSERVER_ACK_EVENT,
  OBSERVER_CHANNEL_EVENT,
  OBSERVER_DOM_EVENT,
  OBSERVER_HELLO_EVENT,
  RADAR_BINDING_NAME,
} from '../core/events.ts';
import { methodOf, protoOf, type Win } from './hooks.ts';
import { P } from './pristine.ts';
import type { Transport } from './recorder.ts';

/** Batches held until the relay has connected; beyond this size they are counted as lost. */
const MAX_PENDING_CHARS = 4_000_000;

/**
 * Extension transport. Batches travel as JSON strings in `CustomEvent`s dispatched on a channel:
 * an `EventTarget` created here, which the isolated-world relay obtains through a handshake on the
 * document (`OBSERVER_CHANNEL_EVENT`). Strings cross the world boundary unchanged in every browser.
 *
 * The page must not be able to silence the channel:
 * - `document.open()`, also run implicitly by a late `document.write()`, erases every listener on
 *   the document, on its window and on the nodes in the document. The channel is not a node, so it
 *   can never be put there and its listeners stay.
 * - The channel is offered only while no relay answers on it. The relay acknowledges every event
 *   on the channel while that event is being dispatched, so a hello dispatched by the page after
 *   the handshake finds a live relay and gets no offer. Without the channel the page can neither
 *   read the batches nor forge them.
 * - A delivery nobody acknowledged means the relay is gone (the extension was reloaded). The batch
 *   is kept and the next relay that says hello gets the channel and what was kept.
 */
export function createDomEventTransport(win: Win): Transport {
  const CustomEventCtor = win.CustomEvent;
  const MouseEventCtor = win.MouseEvent;
  const eventTarget = protoOf(win, 'EventTarget');
  const dispatch = methodOf(eventTarget, 'dispatchEvent');
  const listen = methodOf(eventTarget, 'addEventListener');
  const document = win.document;
  const channel = new win.EventTarget();
  let connected = false;
  let acknowledged = false;
  let pending: string[] = [];
  let pendingChars = 0;

  /** Dispatches on the channel; true when a relay acknowledged it, which it does synchronously. */
  const reach = (detail: string): boolean => {
    acknowledged = false;
    dispatch(channel, new CustomEventCtor(OBSERVER_DOM_EVENT, { detail }));
    return acknowledged;
  };
  const hold = (json: string): boolean => {
    if (pendingChars + json.length > MAX_PENDING_CHARS) return false;
    pending[pending.length] = json;
    pendingChars += json.length;
    return true;
  };
  const offer = () => {
    dispatch(document, new MouseEventCtor(OBSERVER_CHANNEL_EVENT, { relatedTarget: channel }));
  };
  const onAck = () => {
    acknowledged = true;
    if (connected) return;
    connected = true;
    const held = pending;
    pending = [];
    pendingChars = 0;
    // Indexed loop: the page may have replaced the array iterator by now.
    for (let i = 0; i < held.length; i++) {
      const json = held[i] as string;
      if (connected && reach(json)) continue;
      connected = false;
      hold(json);
    }
  };
  const onHello = () => {
    // An empty event is a ping: a relay that still listens answers it.
    if (connected && reach('')) return;
    connected = false;
    offer();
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
      const json = P.stringify(batch) as string;
      if (connected) {
        if (reach(json)) return true;
        connected = false;
      }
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
      const pending = P.apply(binding, win, [P.stringify(batch)]);
      if (pending && typeof pending === 'object') {
        // The binding returns a promise; a closing page rejects it.
        P.apply(P.promiseThen, pending, [undefined, () => {}]);
      }
      return true;
    },
  };
}
