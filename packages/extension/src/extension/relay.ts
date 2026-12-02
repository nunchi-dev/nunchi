/**
 * Isolated-world content script: receives the MAIN-world observer's batches, validates them and
 * forwards them to the background. Runs at document_start in every frame, before page scripts.
 */

import { parseBatch } from '../core/batch.ts';
import { OBSERVER_DOM_EVENT } from '../core/events.ts';
import { ext } from './api.ts';
import type { BatchMessage, DocStartMessage } from './messages.ts';

/** Messages per second forwarded to the background; a page flooding the channel is cut off. */
const MAX_MESSAGES_PER_SECOND = 20;

// getRandomValues, unlike randomUUID, also works on pages that are not a secure context.
const relayDocId = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
  b.toString(16).padStart(2, '0'),
).join('');
const top = window === window.top;
let windowStart = 0;
let sentInWindow = 0;

function send(message: DocStartMessage | BatchMessage): void {
  const now = Date.now();
  if (now - windowStart >= 1000) {
    windowStart = now;
    sentInWindow = 0;
  }
  if (sentInWindow >= MAX_MESSAGES_PER_SECOND) return;
  sentInWindow += 1;
  try {
    ext.runtime.sendMessage(message).catch(() => {});
  } catch {
    // The extension was reloaded or the context is gone.
  }
}

send({ type: 'nunchi:doc-start', url: location.href, top, relayDocId });

document.addEventListener(
  OBSERVER_DOM_EVENT,
  (event) => {
    const batch = parseBatch((event as CustomEvent<unknown>).detail);
    if (batch) send({ type: 'nunchi:batch', batch, relayDocId, top });
  },
  true,
);
