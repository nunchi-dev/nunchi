# @nunchi/css-probes

Generator and decoder for CSS-only (No-JS) probes (registry: `css.nojs-probes`, catalog C6). Each
probe is a condition whose truth the browser reveals by loading a URL: a media query, an
`@supports` condition, a container-query measurement, an `image-set()` choice or an `@font-face`
fallback chain. The server records which URLs arrived and restores the bit set. Mechanisms follow
[Cascading Spy Sheets](https://github.com/cispa/cascading-spy-sheets) (Trampert et al., NDSS 2025,
MIT); the code here is an independent implementation.

Uses: clients without JavaScript, mail clients, and cross-checking values the JS SDK reports. A
JavaScript-level spoofer rarely changes what the CSS engine evaluates.

## Catalog

`CATALOG_V1` (`src/catalog-v1.ts`) has 207 bits:

| Role / mechanism | Bits | Meaning of a load                                                            |
| ---------------- | ---- | ---------------------------------------------------------------------------- |
| Controls         | 3    | Unconditional: page and frame applied the stylesheet, images and fonts load  |
| Canaries         | 3    | Never true: a load means the client fetches URLs regardless of conditions    |
| `@media`         | 59   | Preference and device features, resolution and screen-width intervals        |
| `@supports`      | 40   | Feature set: engine and version                                              |
| `@font-face`     | 22   | `src: local(<name>), ..., url(...)` loads when the font is **not** installed |
| `image-set()`    | 7    | Resolution chosen (one of four) and image types supported                    |
| `@container`     | 73   | One interval per measurement (see below)                                     |

`local()` matches a face's full name or PostScript name, not its family name, so each font probe
lists the regular face's names (for example `local("Yu Gothic Regular"),local("YuGothic-Regular")`
for the family Yu Gothic). A variable font needs names of two kinds: Chromium matches the name the
platform gives its default instance ("Segoe UI Variable Text"), while Firefox matches that name only
until a page has used the family and the font's own full and PostScript names after that ("Segoe UI
Variable", "SegoeUIVariable"). `test/fonts.test.ts` checks the names against the name tables of the
fonts installed wherever the tests run, and `test/browser/fonts.spec.ts` checks every font probe in
the browsers there.

Container measurements: the `ch` width of the default serif, sans-serif, monospace and system-ui
fonts, `lh` (a client without `lh` keeps a 1px fallback width and loads `measure.serif-lh.lt-100`),
the widths of a `<button>` and an `<input type="file">`, the scrollbar width and the top safe-area
inset.

`CATALOG_V2` (`src/catalog-v2.ts`) is version 1, every bit under its number and id, and six bits
after it (213 in all):

- `measure.layout-unit`, the engine's layout unit. The markup lays 192 boxes of `calc(1px / 3)`
  side by side before the container (`repeat` in a measurement), and each box is rounded to the
  unit: 63px in all where it is 1/64 px (Chromium, WebKit, `lt-63.5`) and 64px where it is 1/60 px
  (Gecko, `63.5-64.5`), at every device pixel ratio that the browser tests try. One such box alone
  sits too close to any threshold (Chromium loaded both intervals against 0.33px), so version 1
  left it out.
- `measure.page-zoom`, whether the page zooms the probes (CSS `zoom` on an ancestor). A zoom rounds
  the boxes in the zoomed layout and moves their sum across the bounds (Chromium reads 64px at
  zooms 0.75, 1.5 and 3, Gecko 62px at 0.67 and 65px at 1.33). A fixed box as wide as the viewport
  in the zoomed CSS pixels holds a container of `100vw - 100% + 100px`: 100px and any scrollbar
  without a zoom, 5% of the viewport more or less at a zoom of 1.05 or 0.95. A transformed or
  contained ancestor of the probes also reads another interval.

The layout unit counts only where `measure.page-zoom` loaded `99.5-120.5` and no other interval,
and `measure.layout-unit` loaded one interval. Chromium loads two intervals of the page zoom near
a zoom of 1 (0.99, 1.01, and 1.05 on a 400px viewport), and `css-probe-bits-v2` settles such a
measurement on one of them, so a page zoom listed as unstable drops the layout unit even when it
settles on `99.5-120.5`. What the page zoom cannot see: a zoom within a scrollbar's width of 1
(about 0.99 to 1.015 on a 1280px viewport, less on a wider one) reads as none, and Firefox at 1.01
then reads 63px, Chromium's value. Such zooms are rare; the reading is a likely value there, not a
sure one.

The other bounds stay version 1's: the lab data so far, Linux containers and the reports in this
README, contradicts none of them. The capture server serves version 2 when `-css-catalog` names its
file, and its plans then carry it (the newest version). Analysis reads version 1's tables only so
far: rule R25 and the settling of `norm-css.nojs-probes-v3` (issue #50) leave a version 2 set
alone, so a deployment switches to version 2 only once an analysis suite reads it.

Measurements are encoded one-hot (exactly one interval loads), so a page costs one request per
measurement instead of one per threshold. A measured size that changes while the client lays out
the page can load a second interval; `decode` lists such a measurement as unstable. Bit numbers
and ids are part of recorded evidence: never edit a published version, add a new one.

## Embedding

The markup goes into host pages. Its root is a 1px box that clips its content, so it never widens
the page. The rules for the markup are `!important`, the measured `<button>` and `<input>` are reset
to the user agent's styles (`all: revert`), and every box resets the box properties host resets
commonly set (margins, padding, borders, `box-sizing`, `max-width`, `scrollbar-width`), so the
readings do not depend on the host page's CSS.

The root also carries `lang="en"`, so generic families (`serif`, `monospace`) resolve to the
client's default fonts for Latin text whatever the host's `<html lang>` is, and a host that changes
its language after load does not move the readings. The `ch` and `lh` measurements therefore read
the client's Latin defaults, not those of its locale: Chrome and Edge on Korean Windows read the
Latin serif (`measure.serif-ch.790-810`) where text without a language gets the Korean one
(860-920), and Firefox reads the fonts set for Latin in its font settings. A tag without a language
does not hold in Firefox: it resolves `lang=""` through the fonts of the OS locale and settles them
late (issue #50). On the first page after Firefox 161 started on Korean Windows, `lang=""` loaded
two intervals for `measure.serif-ch` and `measure.monospace-ch` in 9 of 9 runs; with a tag, only
`measure.serif-ch` did, in 4 of 9 runs with `en` (none on English host pages), 5 with `zxx` and 6
with `und`. Later pages loaded one interval each. CSS cannot hold the first layout's load back
without a delay that a mail client would cut short, so the decoder settles such a measurement
instead: `decode` lists it as unstable and, from `css-probe-bits-v2`, reads it as the interval
whose last load came last, the final layout's. It cannot tell two cases apart from that one. A
document asks for an image once, so a layout that goes back to an interval it left (A, B, A) reads
as B. And the server reads the loads of a session's pages together, so a later page that closed
before its final layout can win over an earlier page's final one. A settled measurement that is
still listed as unstable is therefore a likely value, not a sure one.

The scrollbar is measured in a frame, an `<iframe srcdoc>` in the markup with a document of its
own. A host's global `::-webkit-scrollbar` rule reaches every scrollable element of the page and
moved that reading in Chromium and WebKit (Chrome: from 84-86 to 92-99 with `width:4px`), but it
does not reach another document. The frame has the host's origin and inherits its
Content-Security-Policy, so it needs nothing the stylesheet link does not (`frame-src` does not
apply to `srcdoc`). It links the stylesheet again, through `STYLESHEET_URL_TOKEN` (see Use), and
has a control of its own, `control.frame`: when the frame does not load, `decode` leaves the
scrollbar out instead of reading no interval. A non-auto `scrollbar-color` on the probe boxes, the
CSS-only alternative, stops the host rule in Chromium but not in WebKit.

## Use

```ts
import { CATALOG_V1, decode, embedMarkup, generate } from '@nunchi/css-probes';

// Served by the probe server: relative URLs resolve against <prefix><nonce>/<version>/s.css.
const { stylesheet, html, bits } = generate(CATALOG_V1);

// The page links the stylesheet and embeds the markup with the same URL in the probe frame.
const url = '/cp/<nonce>-<tag>/1/s.css';
const page = `<link rel="stylesheet" href="${url}">${embedMarkup(html, url)}`;

// Inline styles (mail): absolute load URLs for one session.
const mail = generate(CATALOG_V1, { base: 'https://probe.example/cp/<page nonce>/1/' });

// Restore the bits from the loads the server recorded.
const result = decode({ catalog: 'nunchi-css', version: 1, bits }, [0, 1, 5, 42]);
```

`embedMarkup` replaces `STYLESHEET_URL_TOKEN` (`{{stylesheet}}`) in the markup with the stylesheet
URL escaped twice for HTML: once for the frame document's `<link href>`, once more because that
document sits in the `srcdoc` attribute. The Go server must do the same,
`strings.ReplaceAll(html, "{{stylesheet}}", html.EscapeString(html.EscapeString(url)))` (with
`html` the package), wherever it embeds the markup; markup that keeps the token still measures
everything but the scrollbar.

`decode` returns the bit string, `controlsLoaded`, canary hits, `preload` (unconditional loading, a
defence proposed by the paper and the behaviour of prefetching mail proxies), `values` (the
condition values of the probes whose own control loaded) and `unstable`: the measurements that
loaded more than one interval. The hits are given in the order they arrived (the server's record
order). The default algorithm, `css-probe-bits-v2`, settles each unstable measurement on the
interval whose last load came last, lists it in `settled` (measurement id to interval id), and
reads only that interval true in the values. `css-probe-bits-v1` (`{ algo: DECODE_ALGO_V1 }`),
which bundles sealed before it hold, reads every loaded interval true and has no `settled`; both
stay computable, and the shared vectors pin each. `controlsLoaded` is true only when every control loaded, the frame's included,
so a consumer checks the probes it uses through `values` rather than through `controlsLoaded`: when
the frame does not load (its token left in place, or frames removed or blocked), `controlsLoaded` is
false and only the scrollbar measurement is missing from `values`. The Go server
(`server/internal/cssprobe`) implements both algorithms (`Decode`, `DecodeCutOff` and
`DecodeVersion`).

A page that cuts the loads off before they are over (the SDK stops waiting after its time limit,
issue #83) then loads the version's cut-off URL, `<version>/cutoff` (`CUT_OFF_PATH`), and the
server records that request as a `cutoff` observation. `decode(catalog, hits, { cutOff: true })`
then reports `cutOff: true` and gives values only for the probes that loaded: a probe that did not
load has no value instead of reading false, so a slow link does not turn into a different set.
The other fields are unchanged, and the result of a set that was not cut off has no `cutOff`
field.

Firefox lists no image that a stylesheet of another origin loads, so the SDK loads such a stylesheet
without applying it and adopts a copy of its rules in the page and in the probe frame, whose images
Firefox lists, each still loaded once. What it does not catch: where that copy fails, the SDK
cannot tell in Firefox that image loads were cut off, and those probes (most of them are background
images) still read false on a slow link. The payload carries the cut too (`probes.cssCutOff`), so
a cut-off request that the SDK cancels after two round trips of the stylesheet, that the page's
policy blocks, or that arrives after the payload, still marks the set; only a payload that a beacon
sent before the probes ended has no such field.

## Generated files

`generated/nunchi-css.v1.json` and `generated/nunchi-css.v2.json` are the catalog documents the
server loads (bit table, stylesheet, markup); `generated/nunchi-css.v1.vectors.json` pins decoder
results that the TypeScript and Go tests both check. The browser tests load version 2, which holds
version 1. Regenerate after changing the generator:

```sh
UPDATE_CATALOG=1 pnpm --filter @nunchi/css-probes test
```

## Tests

- `pnpm --filter @nunchi/css-probes test` (Vitest): generator, catalog, decoder and the font names.
  The font test checks every probe whose family is installed against that family's name tables;
  `NUNCHI_EXPECT_FONT_FAMILIES` (comma-separated) makes it fail when a named family is missing, so
  a runner that ships a family checks it for sure. A family installed only as variable fonts must
  list one of the fonts' own full or PostScript names; the names platforms give their instances
  (from the STAT table) are left to the browser tests. macOS 15 ships PingFang only as variable
  fonts.
- `pnpm --filter @nunchi/css-probes test:browser` (Playwright): loads the generated catalog in host
  pages served by a local stand-in for the probe endpoints and decodes the loads. A typical CSS
  reset, a host language, a language switch after load, host `::-webkit-scrollbar` rules, a
  Content-Security-Policy without frames and probes below the fold must read like a bare page
  (Chromium runs with scrollbars, which Playwright hides by default). Every font
  probe must read as installed exactly when the name tables say its family is installed: in a fresh
  browser, after a page that used every probed family, and on a host page that uses them. CI runs
  Chromium and Firefox on Ubuntu; WebKit, Google Chrome and Firefox on macOS; and Chromium, Google
  Chrome, Microsoft Edge and Firefox on Windows. The macOS and Windows jobs name the families their
  runners ship (`NUNCHI_EXPECT_FONT_FAMILIES`), so those are checked for sure.

Owned by track W4 (server probes).
