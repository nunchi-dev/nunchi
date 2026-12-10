// Entry of the micro-benchmark worker (engine.microbench, J6). It imports only the loop so that
// starting several of them is cheap. Each message runs the integer loop and answers with its
// duration; the page terminates the workers when it is done (plan §7.5).
import { integerLoop } from './bench-loop.js';

interface BenchScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
}

const scope = globalThis as unknown as BenchScope;

scope.onmessage = (event: MessageEvent) => {
  const request = event.data as { type?: string; id?: string; iterations?: number } | null;
  if (request?.type !== 'nunchi:bench' || typeof request.iterations !== 'number') return;
  const started = performance.now();
  const checksum = integerLoop(request.iterations);
  scope.postMessage({
    type: 'nunchi:bench',
    id: request.id,
    ms: performance.now() - started,
    checksum,
  });
};
