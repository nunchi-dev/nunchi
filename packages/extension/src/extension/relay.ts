/**
 * Isolated-world content script: receives the MAIN-world observer's batches, validates them and
 * forwards them to the background. Runs at document_start in every frame, before page scripts.
 * The logic is in `relay-core.ts`.
 */

import { ext } from './api.ts';
import type { WakeMessage, WhoAnswer, WhoMessage } from './messages.ts';
import { startRelay } from './relay-core.ts';

// getRandomValues, unlike randomUUID, also works on pages that are not a secure context.
const relayDocId = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
  b.toString(16).padStart(2, '0'),
).join('');

const top = window === window.top;

const relay = startRelay(
  {
    window,
    document: document as Document & { prerendering?: boolean },
    location,
    Event,
    now: () => Date.now(),
    // The page can cancel every timer of its document, this world's too, but not a task.
    setTimeout: (fn, ms) => {
      const { scheduler } = globalThis as unknown as {
        scheduler?: { postTask(fn: () => void, options: { delay: number }): Promise<unknown> };
      };
      try {
        if (scheduler) {
          scheduler.postTask(fn, { delay: ms }).catch(() => {});
          return;
        }
      } catch {
        // Not available to content scripts after all.
      }
      setTimeout(fn, ms);
    },
    onDocumentReplaced(callback) {
      new MutationObserver(callback).observe(document, { childList: true });
    },
  },
  {
    relayDocId,
    top,
    post(message) {
      try {
        ext.runtime.sendMessage(message).catch(() => {});
      } catch {
        // The extension was reloaded or the context is gone.
      }
    },
  },
);

// The background asks a tab's top-level document which document the tab shows, and tells every
// document of a tab when its URL changed. Unlike the DOM listeners the relay uses for the same
// purposes, the page can neither erase this listener nor stop its events.
ext.runtime.onMessage.addListener(
  (message: WhoMessage | WakeMessage | undefined, sender, sendResponse) => {
    if (sender.id !== ext.runtime.id) return false;
    if (message?.type !== 'nunchi:who' && message?.type !== 'nunchi:wake') return false;
    // A prerendered page that was activated without the relay hearing of it.
    relay.wake();
    if (top && message.type === 'nunchi:who') {
      sendResponse({ relayDocId, url: location.href } satisfies WhoAnswer);
    }
    return false;
  },
);
