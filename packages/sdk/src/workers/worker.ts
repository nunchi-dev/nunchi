// Entry of the dedicated and shared worker the page starts in phase t2. It runs the requested
// collectors with context `worker` or `sharedworker` and posts each result, and then the report,
// back. The page terminates a dedicated worker as soon as the report arrives. A shared worker outlives the port
// the page closes, so it closes itself once no page waits for an answer (plan §7.5).
import { readProp } from '../core/read.js';
import type { ExecContext } from '../core/types.js';
import { answer, isRunRequest, type RunProgress } from './protocol.js';

interface PortLike {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
  start?(): void;
}

interface SharedScopeLike {
  onconnect: ((event: MessageEvent) => void) | null;
  close(): void;
}

interface Tracker {
  begin(): void;
  end(): void;
}

function serve(port: PortLike, context: ExecContext, tracker?: Tracker): void {
  port.onmessage = (event: MessageEvent) => {
    if (!isRunRequest(event.data)) return;
    tracker?.begin();
    const post = (progress: RunProgress) => port.postMessage(progress);
    void answer(event.data, context, post).then((response) => {
      try {
        port.postMessage(response);
      } finally {
        tracker?.end();
      }
    });
  };
  port.start?.();
}

/**
 * A shared worker lives on while any page that connected to it is open, whatever happens to the
 * ports, and the page cannot terminate it. So it closes itself once nothing is pending; a page
 * that connects later starts a fresh instance.
 */
function serveConnections(shared: SharedScopeLike): void {
  // A connection counts from `connect` on: the page posts its request while connecting, but the
  // request arrives a task later, and closing in between would drop it.
  let pending = 0;
  const closeWhenIdle = () => {
    // Checked again a task later: a page whose connect was queued while the last answer went out
    // is served by this instance instead of losing its request to close().
    setTimeout(() => {
      if (pending === 0) shared.close();
    }, 0);
  };
  shared.onconnect = (event: MessageEvent) => {
    const port = readProp(event.ports, '0') as PortLike | undefined;
    if (!port) return;
    pending += 1;
    let connecting = true;
    serve(port, 'sharedworker', {
      begin() {
        if (connecting) connecting = false;
        else pending += 1;
      },
      end() {
        pending -= 1;
        if (pending === 0) closeWhenIdle();
      },
    });
  };
}

const scope = globalThis as unknown as PortLike & Partial<SharedScopeLike>;

if ('onconnect' in scope) {
  // SharedWorkerGlobalScope: one port per connecting page.
  serveConnections(scope as SharedScopeLike);
} else {
  serve(scope, 'worker');
}
