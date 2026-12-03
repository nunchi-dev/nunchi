/**
 * The relay between the MAIN-world observer of one document and the background, as a function of
 * its host objects so it can be tested without a browser.
 *
 * - Channel: the relay asks for the observer's channel on the document and listens on it. The
 *   channel is not a node, so `document.open()` cannot strip it of its listeners, and the relay
 *   acknowledges every event on it, which is how the observer knows not to offer the channel to
 *   anyone else (see `OBSERVER_CHANNEL_EVENT`).
 * - Lifecycle: a document that is prerendering announces itself and sends its batches only once it
 *   is activated, so its events never land on the page the user is looking at. A document restored
 *   from the back/forward cache announces itself again (`nunchi:doc-show`); content scripts do not
 *   run again then.
 * - Rate: at most `MAX_MESSAGES_PER_SECOND` messages go out; the rest wait in a bounded queue, and
 *   events in messages that do not fit are counted in the next batch's `dropped`.
 */

import { parseBatch } from '../core/batch.ts';
import {
  OBSERVER_ACK_EVENT,
  OBSERVER_CHANNEL_EVENT,
  OBSERVER_DOM_EVENT,
  OBSERVER_HELLO_EVENT,
} from '../core/events.ts';
import type { RelayMessage } from './messages.ts';

/** Messages per second forwarded to the background; a page flooding the channel waits. */
export const MAX_MESSAGES_PER_SECOND = 20;
/** Messages waiting to be sent; beyond this, a batch's events are counted as dropped. */
export const MAX_QUEUED_MESSAGES = 200;
/**
 * After a prerendered page is activated, frame documents announce themselves this much later than
 * the top-level document, so the background already shows the activated page when they arrive.
 */
export const FRAME_ACTIVATION_DELAY_MS = 50;

export interface RelayHost {
  window: EventTarget;
  document: EventTarget & { prerendering?: boolean };
  location: { href: string };
  Event: typeof Event;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
}

export interface RelayOptions {
  relayDocId: string;
  top: boolean;
  post(message: RelayMessage): void;
}

export function startRelay(host: RelayHost, options: RelayOptions): void {
  const { relayDocId, top } = options;
  const queue: RelayMessage[] = [];
  let windowStart = Number.NEGATIVE_INFINITY;
  let sentInWindow = 0;
  let pumpScheduled = false;
  let droppedEvents = 0;
  const prerendering = () => host.document.prerendering === true;
  let held = prerendering();
  let activatedAt: number | undefined;

  const pump = () => {
    if (held) {
      // Released when `prerenderingchange` reports the activation, and checked on every message
      // too in case that listener was erased by `document.open()`.
      if (prerendering()) return;
      if (!top) {
        if (activatedAt === undefined) {
          activatedAt = host.now();
          host.setTimeout(pump, FRAME_ACTIVATION_DELAY_MS);
          return;
        }
        if (host.now() - activatedAt < FRAME_ACTIVATION_DELAY_MS) return;
      }
      held = false;
    }
    while (queue.length > 0) {
      const now = host.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        sentInWindow = 0;
      }
      if (sentInWindow >= MAX_MESSAGES_PER_SECOND) {
        if (!pumpScheduled) {
          pumpScheduled = true;
          host.setTimeout(
            () => {
              pumpScheduled = false;
              pump();
            },
            Math.max(0, windowStart + 1000 - now),
          );
        }
        return;
      }
      const message = queue.shift() as RelayMessage;
      if (message.type === 'nunchi:batch' && droppedEvents > 0) {
        message.batch.dropped = (message.batch.dropped ?? 0) + droppedEvents;
        droppedEvents = 0;
      }
      sentInWindow += 1;
      options.post(message);
    }
  };

  const enqueue = (message: RelayMessage) => {
    if (queue.length >= MAX_QUEUED_MESSAGES) {
      if (message.type === 'nunchi:batch') {
        droppedEvents += message.batch.events.length + (message.batch.dropped ?? 0);
      }
      return;
    }
    queue.push(message);
    pump();
  };

  enqueue({ type: 'nunchi:doc-start', url: host.location.href, top, relayDocId });

  host.document.addEventListener('prerenderingchange', () => pump());
  host.window.addEventListener('pageshow', (event) => {
    if ((event as PageTransitionEvent).persisted) {
      enqueue({ type: 'nunchi:doc-show', url: host.location.href, top, relayDocId });
    }
  });

  let channel: EventTarget | undefined;
  const onChannelEvent = (event: Event) => {
    // Acknowledged before anything else: the observer takes an unanswered event as "no relay" and
    // offers its channel again. An event without a batch is its ping.
    channel?.dispatchEvent(new host.Event(OBSERVER_ACK_EVENT));
    const batch = parseBatch((event as CustomEvent<unknown>).detail);
    if (batch) enqueue({ type: 'nunchi:batch', batch, relayDocId, top });
  };
  // The first channel offered is the observer's: both run before any page script.
  host.document.addEventListener(
    OBSERVER_CHANNEL_EVENT,
    (event) => {
      // Offers are for the relay only: listeners the page adds later never see one.
      event.stopImmediatePropagation();
      const offered = (event as MouseEvent).relatedTarget as EventTarget | null;
      if (channel || !offered || typeof offered.addEventListener !== 'function') return;
      channel = offered;
      channel.addEventListener(OBSERVER_DOM_EVENT, onChannelEvent, true);
      channel.dispatchEvent(new host.Event(OBSERVER_ACK_EVENT));
    },
    true,
  );
  // In case the observer started first and its offer went unheard.
  host.document.dispatchEvent(new host.Event(OBSERVER_HELLO_EVENT));
}
