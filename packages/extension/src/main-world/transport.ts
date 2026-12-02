import { OBSERVER_DOM_EVENT, RADAR_BINDING_NAME } from '../core/events.ts';
import { methodOf, protoOf, type Win } from './hooks.ts';
import { P } from './pristine.ts';
import type { Transport } from './recorder.ts';

/**
 * Extension transport: a `CustomEvent` on the document carrying the batch as a JSON string, read
 * by the isolated-world relay. Strings cross the world boundary unchanged in every browser.
 */
export function createDomEventTransport(win: Win): Transport {
  const CustomEventCtor = win.CustomEvent;
  const dispatch = methodOf(protoOf(win, 'EventTarget'), 'dispatchEvent');
  const document = win.document;
  return {
    send(batch) {
      dispatch(document, new CustomEventCtor(OBSERVER_DOM_EVENT, { detail: P.stringify(batch) }));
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
      if (typeof binding !== 'function') return;
      const pending = P.apply(binding, win, [P.stringify(batch)]);
      if (pending && typeof pending === 'object') {
        // The binding returns a promise; a closing page rejects it.
        P.apply(P.promiseThen, pending, [undefined, () => {}]);
      }
    },
  };
}
