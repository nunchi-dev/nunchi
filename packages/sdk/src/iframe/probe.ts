// Entry loaded inside the sandboxed iframe (sandbox="allow-scripts", opaque origin). It runs the
// requested collectors with context `iframe` and answers its parent. The parent removes the iframe
// as soon as the report arrives (plan §7.5).
import { answer, isRunRequest } from '../workers/protocol.js';

const parentWindow = globalThis.parent as Window | undefined;

if (parentWindow && (parentWindow as unknown) !== globalThis) {
  addEventListener('message', (event: MessageEvent) => {
    if (event.source !== parentWindow || !isRunRequest(event.data)) return;
    // The opaque origin cannot name the parent's origin; the report holds no secrets.
    void answer(event.data, 'iframe').then((response) => parentWindow.postMessage(response, '*'));
  });
  parentWindow.postMessage({ type: 'nunchi:ready' }, '*');
}
