import { CATALOG_V1 } from './catalog-v1.js';
import type { ProbeCatalog } from './types.js';

/**
 * Catalog version 2: version 1 unchanged (every bit keeps its number and id) and, after it, the
 * engine's layout unit. 192 boxes of `calc(1px / 3)` side by side are 63px wide where each box
 * is rounded down to 1/64 px (Chromium, WebKit: 21/64 px each) and 64px where it is rounded to
 * 1/60 px (Gecko: 20/60 px), at every device pixel ratio (Playwright 1.65.2, Linux, ratios 1 and
 * 2). One box alone sits too close to any threshold: against 0.33px, Chromium loaded both
 * intervals in the lab (docs/proposals/W4-contract.md, Follow-ups), so version 1 left it out.
 *
 * The other bounds stay those of version 1: the lab data so far is Linux containers and the
 * reports in README.md, which none of them contradicts.
 *
 * Never reorder or edit a published version: bit numbers and ids are part of recorded evidence.
 */
export const CATALOG_V2: ProbeCatalog = {
  name: 'nunchi-css',
  version: 2,
  groups: [
    ...CATALOG_V1.groups,
    {
      kind: 'container',
      group: 'measure.layout-unit',
      repeat: { count: 192, style: 'width:calc(1px / 3)' },
      style: 'width:100%',
      bounds: [63.5, 64.5],
    },
  ],
};
