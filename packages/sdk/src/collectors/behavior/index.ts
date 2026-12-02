import type { Collector } from '../../core/types.js';

/**
 * Behavioural biometrics (catalog K, registry category `behavior`). Timing and key classes only:
 * key values are never stored (ADR 0004).
 */
export const behaviorCollectors: readonly Collector[] = [];
