import type { Collector } from '../../core/types.js';
import { layoutDefaultsCollector } from './layout-defaults.js';
import { mediaQueriesCollector } from './media-queries.js';
import { supportsCollector } from './supports.js';
import { systemColorsCollector } from './system-colors.js';
import { systemFontsCollector } from './system-fonts.js';

export { type LayoutDefaultsRaw, layoutDefaultsCollector } from './layout-defaults.js';
export { type MediaQueriesRaw, mediaQueriesCollector } from './media-queries.js';
export { type SupportsRaw, supportsCollector } from './supports.js';
export { type SystemColorsRaw, systemColorsCollector } from './system-colors.js';
export { type SystemFontsRaw, systemFontsCollector } from './system-fonts.js';

/**
 * CSS and layout signals read from script (catalog C1–C5, registry category `css`). The registry
 * also lists the `css` context for C1 and C5: those CSS-only probes are served by the server
 * (packages/css-probes, W4), not by the SDK.
 */
export const cssCollectors: readonly Collector[] = [
  mediaQueriesCollector,
  systemColorsCollector,
  systemFontsCollector,
  layoutDefaultsCollector,
  supportsCollector,
];
