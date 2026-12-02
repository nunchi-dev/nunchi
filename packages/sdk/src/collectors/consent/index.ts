import type { Collector } from '../../core/types.js';

/**
 * T3 collectors that run only after explicit per-feature consent (catalog H4–H6). They may show a
 * browser permission prompt, so the runner skips them unless the consent UI granted the
 * permission they declare in `requires.permission`.
 */
export const consentCollectors: readonly Collector[] = [];
