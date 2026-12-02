import type { Collector } from '../../core/types.js';
import { navigatorCollector } from './navigator.js';

export { type NavigatorRaw, navigatorCollector } from './navigator.js';

/** Browser and environment properties (catalog B, registry category `env`). */
export const envCollectors: readonly Collector[] = [navigatorCollector];
