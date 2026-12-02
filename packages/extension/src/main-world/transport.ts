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
 * Extension transport. Batches travel as JSON strings in `CustomEvent`s dispatched on a channel
 * node: an element created here and never inserted into the document, which the isolated-world
 * relay obtains through a handshake on the document (`OBSERVER_CHANNEL_EVENT`). `document.open()`,
 * also run implicitly by a late `document.write()`, erases every listener on the document and the
 * window, so a channel on the document would go deaf; listeners on a node outside the document
 * stay. Strings cross the world boundary unchanged in every browser.
 */
export function createDomEventTransport(win: Win): Transport {
  const CustomEventCtor = win.CustomEvent;
  const MouseEventCtor = win.MouseEvent;
  const eventTarget = protoOf(win, 'EventTarget');
  const dispatch = methodOf(eventTarget, 'dispatchEvent');
  const listen = methodOf(eventTarget, 'addEventListener');
  const document = win.document;
  const channel = methodOf(protoOf(win, 'Document'), 'createElement')(document, 'nunchi-channel');
  let connected = false;
  let pending: string[] = [];
  let pendingChars = 0;

  const deliver = (json: string) => {
    dispatch(channel, new CustomEventCtor(OBSERVER_DOM_EVENT, { detail: json }));
  };
  const offer = () => {
    dispatch(
      document,
      new MouseEventCtor(OBSERVER_CHANNEL_EVENT, { relatedTarget: channel as EventTarget }),
    );
  };
  listen(
    channel,
    OBSERVER_ACK_EVENT,
    () => {
      if (connected) return;
      connected = true;
      const held = pending;
      pending = [];
      pendingChars = 0;
      // Indexed loop: the page may have replaced the array iterator by now.
      for (let i = 0; i < held.length; i++) deliver(held[i] as string);
    },
    true,
  );
  // A relay that starts after the observer asks for the channel again.
  listen(document, OBSERVER_HELLO_EVENT, offer, true);
  offer();

  return {
    send(batch) {
      const json = P.stringify(batch) as string;
      if (connected) {
        deliver(json);
        return true;
      }
      if (pendingChars + json.length > MAX_PENDING_CHARS) return false;
      pending[pending.length] = json;
      pendingChars += json.length;
      return true;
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
