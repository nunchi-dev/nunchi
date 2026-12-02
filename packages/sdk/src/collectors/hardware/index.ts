import type { Collector } from '../../core/types.js';

/**
 * Hardware and sensor signals that need no permission prompt (catalog H1–H3, registry category
 * `hardware`). The permission-gated items H4–H6 live in `consent/`.
 */
export const hardwareCollectors: readonly Collector[] = [];
