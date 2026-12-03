// MAIN-world content script of the extension: runs at document_start in every frame.
import type { Win } from './hooks.ts';
import { installObserver } from './install.ts';
import { createDomEventTransport } from './transport.ts';

installObserver(window as Win, {
  transport: createDomEventTransport(window as Win),
  emitAllRequests: false,
});
