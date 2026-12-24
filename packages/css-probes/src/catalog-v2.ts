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
 * A page zoom (CSS `zoom` on an ancestor, as `html{zoom:1.5}`) rounds the boxes in the zoomed
 * layout and moves the sum across the bounds (Chromium reads 64px at 0.75, 1.5 and 3; Gecko 62px
 * at 0.67 and 65px at 1.33). `measure.page-zoom` tells such a page: a fixed box as wide as the
 * viewport in the zoomed CSS pixels (viewport / zoom) holds a container of
 * `100vw - 100% + 100px`, and `100vw` is the viewport whatever the zoom. Without a zoom it is 100px
 * and a scrollbar more (up to 20px); a zoom of 0.95 or 1.05 moves it by 5% of the viewport. Read
 * the layout unit only where the page zoom loaded `99.5-120.5` and no other interval, and the
 * layout unit itself one interval: Chromium loads two intervals of the page zoom near a zoom of 1
 * (0.99, 1.01), and `css-probe-bits-v2` would settle them on one, so an unstable page zoom drops
 * the layout unit too. A zoom within a scrollbar's width of 1 (about 0.99 to 1.015 on a 1280px
 * viewport, less on a wider one) still reads as none: Gecko at 1.01 then reads 63px, Blink's
 * value. Where an ancestor of the probes is transformed or contained, the fixed box is not the
 * viewport's and it reads another interval too.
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
    {
      kind: 'container',
      group: 'measure.page-zoom',
      wrapStyle: 'position:fixed;left:0;top:0;width:100%',
      style: 'width:calc(100vw - 100% + 100px)',
      bounds: [99.5, 120.5],
    },
  ],
};
