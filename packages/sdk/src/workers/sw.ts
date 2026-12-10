// Entry of the probe service worker. The page registers it under a scope that controls no page,
// sends one request over a MessageChannel, and unregisters it as soon as the report arrives
// (plan §7.5). It never intercepts fetches.
import { readProp } from '../core/read.js';
import { answer, isRunRequest } from './protocol.js';

interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface ServiceWorkerScopeLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  skipWaiting?(): Promise<void>;
  clients?: { claim(): Promise<void> };
}

const scope = globalThis as unknown as ServiceWorkerScopeLike;

scope.addEventListener('install', (event) => {
  (event as ExtendableEventLike).waitUntil(scope.skipWaiting?.() ?? Promise.resolve());
});

scope.addEventListener('message', (event) => {
  const message = event as MessageEvent;
  const port = readProp(message.ports, '0') as MessagePort | undefined;
  if (!port || !isRunRequest(message.data)) return;
  const done = answer(message.data, 'serviceworker').then((response) => port.postMessage(response));
  const extendable = event as Partial<ExtendableEventLike>;
  if (typeof extendable.waitUntil === 'function') extendable.waitUntil(done);
});
