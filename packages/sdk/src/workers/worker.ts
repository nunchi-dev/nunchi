// Entry of the dedicated and shared worker the page starts in phase t2. It runs the requested
// collectors with context `worker` and posts the report back. The page terminates a dedicated
// worker and closes its shared-worker port as soon as the report arrives (plan §7.5).
import { readProp } from '../core/read.js';
import { answer, isRunRequest } from './protocol.js';

interface PortLike {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
  start?(): void;
}

function serve(port: PortLike): void {
  port.onmessage = (event: MessageEvent) => {
    if (!isRunRequest(event.data)) return;
    void answer(event.data, 'worker').then((response) => port.postMessage(response));
  };
  port.start?.();
}

const scope = globalThis as unknown as PortLike & {
  onconnect?: ((event: MessageEvent) => void) | null;
};

if ('onconnect' in scope) {
  // SharedWorkerGlobalScope: one port per connecting page.
  scope.onconnect = (event: MessageEvent) => {
    const port = readProp(event.ports, '0') as PortLike | undefined;
    if (port) serve(port);
  };
} else {
  serve(scope);
}
