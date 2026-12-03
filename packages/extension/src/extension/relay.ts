/**
 * Isolated-world content script: receives the MAIN-world observer's batches, validates them and
 * forwards them to the background. Runs at document_start in every frame, before page scripts.
 * The logic is in `relay-core.ts`.
 */

import { ext } from './api.ts';
import type { WhoAnswer, WhoMessage } from './messages.ts';
import { startRelay } from './relay-core.ts';

// getRandomValues, unlike randomUUID, also works on pages that are not a secure context.
const relayDocId = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
  b.toString(16).padStart(2, '0'),
).join('');

const top = window === window.top;

if (top) {
  // The background asks which document the tab shows. Unlike the DOM listeners the relay uses
  // for the same purpose, the page can neither erase this listener nor stop its event.
  ext.runtime.onMessage.addListener((message: WhoMessage | undefined, sender, sendResponse) => {
    if (sender.id !== ext.runtime.id || message?.type !== 'nunchi:who') return false;
    sendResponse({ relayDocId, url: location.href } satisfies WhoAnswer);
    return false;
  });
}

startRelay(
  {
    window,
    document: document as Document & { prerendering?: boolean },
    location,
    Event,
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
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
