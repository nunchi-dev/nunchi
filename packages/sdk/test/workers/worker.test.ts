import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunRequest, RunResponse } from '../../src/workers/protocol.js';

// The worker entry runs against a fake global scope. The test releases each answer itself, so it
// decides which requests are in flight.
const answers = vi.hoisted(() => new Map<string, () => void>());
/** The context each request was answered in. */
const contexts = vi.hoisted(() => new Map<string, string>());
vi.mock('../../src/workers/protocol.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/workers/protocol.js')>()),
  answer: (request: RunRequest, context: string) =>
    new Promise<RunResponse>((resolve) => {
      contexts.set(request.id, context);
      answers.set(request.id, () => resolve(report(request.id)));
    }),
}));

function report(id: string): RunResponse {
  return { type: 'nunchi:report', id, report: { results: [], skipped: [], blobs: [] } };
}

function request(id: string): RunRequest {
  return { type: 'nunchi:run', id, consentTier: 'T1', grantedPermissions: [], ids: [] };
}

class FakePort {
  onmessage: ((event: MessageEvent) => void) | null = null;
  readonly posted: unknown[] = [];
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  start() {}
  /** A message from the page. */
  send(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

/** Loads the worker entry in a fresh SharedWorkerGlobalScope stand-in. */
async function sharedWorker() {
  const close = vi.fn();
  vi.stubGlobal('onconnect', null);
  vi.stubGlobal('close', close);
  vi.resetModules();
  await import('../../src/workers/worker.js');
  const scope = globalThis as unknown as { onconnect: (event: MessageEvent) => void };
  return {
    close,
    connect() {
      const port = new FakePort();
      scope.onconnect({ ports: [port] } as unknown as MessageEvent);
      return port;
    },
  };
}

/** Runs the microtasks that post a released answer, but no task. */
const microtasks = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const tasks = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => {
  vi.unstubAllGlobals();
  answers.clear();
  contexts.clear();
});

describe('shared worker', () => {
  it('closes itself once the request of the page is answered', async () => {
    const worker = await sharedWorker();
    const page = worker.connect();
    page.send(request('a'));
    await tasks();
    expect(worker.close).not.toHaveBeenCalled();

    answers.get('a')?.();
    await tasks();
    expect(page.posted).toEqual([report('a')]);
    expect(contexts.get('a')).toBe('sharedworker');
    expect(worker.close).toHaveBeenCalledTimes(1);
  });

  it('stays open while a second page waits for its answer', async () => {
    const worker = await sharedWorker();
    const first = worker.connect();
    const second = worker.connect();
    first.send(request('a'));
    second.send(request('b'));

    answers.get('a')?.();
    await tasks();
    expect(first.posted).toEqual([report('a')]);
    expect(worker.close).not.toHaveBeenCalled();

    answers.get('b')?.();
    await tasks();
    expect(second.posted).toEqual([report('b')]);
    expect(worker.close).toHaveBeenCalledTimes(1);
  });

  it('serves a page that connected while the last answer went out', async () => {
    const worker = await sharedWorker();
    const first = worker.connect();
    first.send(request('a'));
    answers.get('a')?.();
    await microtasks();
    expect(first.posted).toEqual([report('a')]);
    // The second page connects before the idle check runs; its request comes a task later.
    const second = worker.connect();
    await tasks();
    expect(worker.close).not.toHaveBeenCalled();

    second.send(request('b'));
    answers.get('b')?.();
    await tasks();
    expect(second.posted).toEqual([report('b')]);
    expect(worker.close).toHaveBeenCalledTimes(1);
  });
});

describe('dedicated worker', () => {
  it('answers and leaves termination to the page', async () => {
    const posted: unknown[] = [];
    const close = vi.fn();
    vi.stubGlobal('onmessage', null);
    vi.stubGlobal('postMessage', (message: unknown) => posted.push(message));
    vi.stubGlobal('close', close);
    vi.resetModules();
    await import('../../src/workers/worker.js');
    const scope = globalThis as unknown as { onmessage: (event: MessageEvent) => void };

    scope.onmessage({ data: request('a') } as MessageEvent);
    answers.get('a')?.();
    await tasks();
    expect(posted).toEqual([report('a')]);
    expect(contexts.get('a')).toBe('worker');
    expect(close).not.toHaveBeenCalled();
  });
});
