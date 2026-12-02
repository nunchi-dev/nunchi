import type { Collector } from '../../core/types.js';
import { adblockCollector } from './adblock.js';
import { automationCollector } from './automation.js';
import { domTracesCollector } from './dom-traces.js';

export { type AdblockRaw, adblockCollector } from './adblock.js';
export { type AutomationRaw, automationCollector } from './automation.js';
export { type DomTracesRaw, domTracesCollector } from './dom-traces.js';

/**
 * Extensions, installed software and execution environment (catalog E1, E2, E5). E3, E4 and E6
 * are derived on the server from other signals.
 */
export const extCollectors: readonly Collector[] = [
  adblockCollector,
  domTracesCollector,
  automationCollector,
];
