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

const relay = startRelay(
  {
    window,
    document: document as Document & { prerendering?: boolean },
    location,
    // This world's own global, which page scripts cannot reach. An `about:blank` or `srcdoc`
    // document has the origin of the document that made it, which its URL does not tell.
    origin: () => (typeof self.origin === 'string' ? self.origin : undefined),
    // Only the frame that holds a `srcdoc` document can write it, so a sandboxed one's code is
    // that frame's (Chromium and Firefox 159 both tell its origin). Where it is not told, the code
    // stays of no known site.
    parentOrigin: () => {
      if (self.origin !== 'null' || !location.href.startsWith('about:srcdoc')) return undefined;
      const ancestors = (location as { ancestorOrigins?: DOMStringList }).ancestorOrigins;
      const parent = ancestors && ancestors.length > 0 ? ancestors.item(0) : null;
      return parent ?? undefined;
    },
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

if (top) {
  // The background asks which document the tab shows. Unlike the DOM listeners the relay uses for
  // the same purpose, the page can neither erase this listener nor stop its event.
  ext.runtime.onMessage.addListener((message: WhoMessage | undefined, sender, sendResponse) => {
    if (sender.id !== ext.runtime.id || message?.type !== 'nunchi:who') return false;
    // It may be a prerendered page that was activated without the relay hearing of it.
    relay.wake();
    sendResponse({ relayDocId, url: location.href } satisfies WhoAnswer);
    return false;
  });
}
