// Radar build of the observer: injected by Playwright as an init script into every frame and
// reporting to the crawler's binding. Also used by the extension's browser tests.
import type { Win } from './hooks.ts';
import { installObserver } from './install.ts';
import { createBindingTransport } from './transport.ts';

installObserver(window as Win, {
  transport: createBindingTransport(window as Win),
  emitAllRequests: true,
  everyScript: true,
});
