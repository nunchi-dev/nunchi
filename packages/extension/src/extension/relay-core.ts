/**
 * The relay between the MAIN-world observer of one document and the background, as a function of
 * its host objects so it can be tested without a browser.
 *
 * - Channel: the relay asks for the observer's channel on the document and listens on it. The
 *   channel is not a node, so `document.open()` cannot strip it of its listeners. The relay
 *   acknowledges every event on it, and an offer of the channel it already holds; once it has,
 *   the observer never offers the channel to anyone (see `OBSERVER_CHANNEL_EVENT`).
 * - Lifecycle: a document that is prerendering announces itself and sends its batches only once it is activated, so its events never land on the page the user is looking at.
 *   The page cannot keep the activation from the relay: its listener on the window, in the capture
 *   phase, is there before any of the page's, and any message from the observer or the background
 *   checks as well. A document restored from the back/forward cache announces itself again
 *   (`nunchi:doc-show`); content scripts do not run again then. `document.open()` erases the
 *   listeners these depend on, so they are added again whenever the document's content is replaced
 *   and whenever the observer reports.
 * - Rate: at most `MAX_MESSAGES_PER_SECOND` batches go out; the rest wait in a bounded queue, and
 *   events in batches that do not fit are counted in the next batch's `dropped`. A batch without
 *   events, only counts, joins one that waits, so it never takes the place of events.
 *   Announcements go out ahead of the queue: without one the background rejects the document's
 *   batches.
 */

import { parseBatch } from '../core/batch.ts';
import {
  OBSERVER_ACK_EVENT,
  OBSERVER_CHANNEL_EVENT,
  OBSERVER_DOM_EVENT,
  OBSERVER_HELLO_EVENT,
  type ObserverBatch,
} from '../core/events.ts';
import type { BatchMessage, DocShowMessage, DocStartMessage, RelayMessage } from './messages.ts';

/** Batches per second forwarded to the background; a page flooding the channel waits. */
export const MAX_MESSAGES_PER_SECOND = 20;
/** Batches waiting to be sent; beyond this, a batch's events are counted as dropped. */
export const MAX_QUEUED_MESSAGES = 200;
/**
 * After a prerendered page is activated or a page is restored from the back/forward cache, frame
 * documents announce themselves this much later than the top-level document, so the background
 * already shows that page when they arrive.
 */
export const FRAME_ACTIVATION_DELAY_MS = 50;

export interface RelayHost {
  window: Pick<EventTarget, 'addEventListener'>;
  document: EventTarget & { prerendering?: boolean };
  location: { href: string };
  /** The document's origin, read in the isolated world (`self.origin`); the page cannot change it. */
  origin?(): string | undefined;
  /**
   * For a sandboxed `srcdoc` document, the origin of the frame that holds it, read in the isolated
   * world (`location.ancestorOrigins`); undefined for any other document or where it is not told.
   */
  parentOrigin?(): string | undefined;
  Event: typeof Event;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  /**
   * Calls back whenever the document's children are replaced, which is what `document.open()`
   * does after erasing the listeners. A mutation observer, unlike a listener, survives that.
   */
  onDocumentReplaced?(callback: () => void): void;
}

export interface RelayOptions {
  relayDocId: string;
  top: boolean;
  post(message: RelayMessage): void;
}

export interface Relay {
  /** Sends what waited for the document's activation, if it is no longer prerendering. */
  wake(): void;
}

export function startRelay(host: RelayHost, options: RelayOptions): Relay {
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
      const message = queue[0] as RelayMessage;
      const now = host.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        sentInWindow = 0;
      }
      // Only batches wait for the next second: announcements are few and cannot be forged.
      if (message.type === 'nunchi:batch' && sentInWindow >= MAX_MESSAGES_PER_SECOND) {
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
      queue.shift();
      if (message.type === 'nunchi:batch' && droppedEvents > 0) {
        message.batch.dropped = (message.batch.dropped ?? 0) + droppedEvents;
        droppedEvents = 0;
      }
      sentInWindow += 1;
      options.post(message);
    }
  };

  const enqueue = (message: BatchMessage) => {
    const last = queue.at(-1);
    if (last?.type === 'nunchi:batch') {
      if (message.batch.events.length === 0) {
        addCounts(last.batch, message.batch);
        return;
      }
      if (last.batch.events.length === 0) {
        addCounts(message.batch, last.batch);
        queue.pop();
      }
    }
    if (queue.length >= MAX_QUEUED_MESSAGES) {
      droppedEvents += message.batch.events.length + (message.batch.dropped ?? 0);
      return;
    }
    queue.push(message);
    pump();
  };

  /** Puts an announcement ahead of the waiting batches; it is never dropped. */
  const announce = (type: 'nunchi:doc-start' | 'nunchi:doc-show') => {
    let at = 0;
    while (at < queue.length && queue[at]?.type !== 'nunchi:batch') at += 1;
    // One announcement of a kind is enough while the previous one is still waiting.
    if (queue[at - 1]?.type !== type) {
      const message: DocStartMessage | DocShowMessage = {
        type,
        url: host.location.href,
        top,
        relayDocId,
      };
      queue.splice(at, 0, message);
    }
    pump();
  };

  announce('nunchi:doc-start');

  const onActivation = () => pump();
  const onPageshow = (event: Event) => {
    // Only the browser's own event: the page can dispatch one of its own.
    if (!event.isTrusted || !(event as PageTransitionEvent).persisted) return;
    if (top) announce('nunchi:doc-show');
    else host.setTimeout(() => announce('nunchi:doc-show'), FRAME_ACTIVATION_DELAY_MS);
  };
  // `document.open()` erases both listeners; adding the same listener again is a no-op otherwise.
  // The activation is fired at the document: a window listener in the capture phase hears it
  // first, and this one before any the page adds, which could stop the event.
  const arm = () => {
    host.window.addEventListener('prerenderingchange', onActivation, true);
    host.window.addEventListener('pageshow', onPageshow);
  };
  arm();
  host.onDocumentReplaced?.(arm);

  let channel: EventTarget | undefined;
  const onChannelEvent = (event: Event) => {
    // Acknowledged before anything else: the observer takes an unanswered event as "no relay" and
    // offers its channel again. An event without a batch is its ping.
    channel?.dispatchEvent(new host.Event(OBSERVER_ACK_EVENT));
    arm();
    const batch = parseBatch((event as CustomEvent<unknown>).detail);
    if (batch) {
      const message: BatchMessage = { type: 'nunchi:batch', batch, relayDocId, top };
      const origin = host.origin?.();
      if (typeof origin === 'string') message.origin = origin;
      const parentOrigin = host.parentOrigin?.();
      if (typeof parentOrigin === 'string') message.parentOrigin = parentOrigin;
      enqueue(message);
    } else pump();
  };
  // The first channel offered is the observer's: both run before any page script.
  host.document.addEventListener(
    OBSERVER_CHANNEL_EVENT,
    (event) => {
      // Offers are for the relay only: listeners the page adds later never see one.
      event.stopImmediatePropagation();
      const offered = (event as MouseEvent).relatedTarget as EventTarget | null;
      // The observer offers the same channel again when it has not heard from this relay yet.
      if (channel && offered === channel) {
        channel.dispatchEvent(new host.Event(OBSERVER_ACK_EVENT));
        return;
      }
      if (channel || !offered || typeof offered.addEventListener !== 'function') return;
      channel = offered;
      channel.addEventListener(OBSERVER_DOM_EVENT, onChannelEvent, true);
      channel.dispatchEvent(new host.Event(OBSERVER_ACK_EVENT));
    },
    true,
  );
  // In case the observer started first and its offer went unheard.
  host.document.dispatchEvent(new host.Event(OBSERVER_HELLO_EVENT));
  return { wake: pump };
}

/** Adds the counts of a batch without events to another batch of the document. */
function addCounts(to: ObserverBatch, from: ObserverBatch): void {
  if (from.dropped !== undefined) to.dropped = (to.dropped ?? 0) + from.dropped;
  for (const [key, count] of Object.entries(from.suppressed ?? {})) {
    to.suppressed ??= {};
    to.suppressed[key] = (to.suppressed[key] ?? 0) + count;
  }
}
