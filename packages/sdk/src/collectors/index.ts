import type { Collector } from '../core/types.js';
import { audioCollectors } from './audio/index.js';
import { navigatorCollector } from './env/navigator.js';
import { renderCollectors } from './render/index.js';

export { type NavigatorRaw, navigatorCollector } from './env/navigator.js';

/** Every implemented collector, in registry order. Tracks append theirs here. */
export const collectors: readonly Collector[] = [
  navigatorCollector,
  ...renderCollectors,
  ...audioCollectors,
];
