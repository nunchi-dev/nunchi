import { attempt, documentOf, finiteOrNull, hasMethod, removeQuietly } from '../../core/probe.js';
import { readProp } from '../../core/read.js';

/**
 * Inline style of the probe host. `all: initial` stops the page's inherited styles (font,
 * spacing, text-transform, colour) at the host. `font-size: medium` follows it because WebKit gives
 * the host the 16px of `all: initial` as a fixed size, not as the `medium` keyword, when the page
 * sets an absolute font size on html or body; a monospace span then keeps 16px instead of its own
 * default size (13px). `all` leaves `direction` and `unicode-bidi` alone, so the host resets them
 * too: right-to-left text changes the width of WebKit's inputs. `position: fixed` keeps the probes
 * at one place of the viewport wherever the page is scrolled: Firefox takes a rect's size from
 * edges rounded to 1/65536px, so the sizes of probes that scroll with the page change. Every
 * declaration is !important because an important inline declaration beats any page rule that
 * matches the host, important ones included.
 */
const HOST_STYLE = [
  'all:initial',
  'font-size:medium',
  'direction:ltr',
  'unicode-bidi:normal',
  'position:fixed',
  'left:-10000px',
  'top:0',
  'visibility:hidden',
  'pointer-events:none',
  'contain:layout style',
]
  .map((declaration) => `${declaration}!important`)
  .join(';');

/**
 * The language of the probes. A shadow tree takes its host's language, and the host would take the
 * page's (`<html lang>`): Gecko picks default fonts, the default monospace size and line heights
 * by language group, and `all` does not reset it. The host states this language instead, and the
 * collectors record it in their params.
 */
export const PROBE_LANG = 'en';

/**
 * Whether `withShadowProbe` can run in this scope. Without shadow DOM the probes would sit in the
 * page and measure its styles, so the collectors using it skip as unsupported instead.
 */
export function shadowProbeSupported(scope: object): boolean {
  return hasMethod(readProp(documentOf(scope), 'documentElement'), 'attachShadow');
}

/**
 * Calls `build` with a closed shadow root attached to an off-screen host, then removes the host,
 * also when `build` throws. Document style sheets do not apply inside a shadow tree and the host
 * passes on only initial values and its own language (PROBE_LANG), so the probes `build` appends
 * show the engine's defaults whatever style rules the page has; its @font-face rules do apply
 * (see page-fonts.ts). `build` must be synchronous: the host never outlives one task, so it is
 * never rendered.
 *
 * The host is a child of the root element, not of body. `all: initial` resets the host's own
 * `zoom` and transform, but those of an ancestor scale everything below it, and pages set them on
 * body (scaled dashboards, zoom extensions). On the root element they still reach the probes, and
 * so does zoom that an embedding page applies to the frame the SDK runs in (on html, body or any
 * other ancestor of the iframe): Chromium and Firefox lay the frame out at the zoomed scale, so
 * form controls and line heights come out different while CSS px boxes still measure exactly, and
 * WebKit scales it by the inverse. The geometry collectors therefore record `measureProbeBox` and
 * `isFramed`.
 */
export function withShadowProbe<T>(document: Document, build: (root: ShadowRoot) => T): T {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('lang', PROBE_LANG);
  host.style.cssText = HOST_STYLE;
  // Closed, so page scripts cannot reach the probes through host.shadowRoot. Attached before the
  // host is inserted: if it throws, nothing has entered the document.
  const root = host.attachShadow({ mode: 'closed' });
  document.documentElement.appendChild(host);
  try {
    return build(root);
  } finally {
    removeQuietly(host);
  }
}

/**
 * CSS size of the reference box: more than twice as wide and tall as the largest probe (a family
 * span at 32px, under 400px wide and 44px high in all three engines). A scale, skew or rotation then
 * moves the box's edges at least as far as any probe's, so less of it is lost in the engines'
 * layout units (1/64px in Chromium and WebKit, 1/60px in Firefox). A 100 × 50 box stayed exact
 * under rotate(0.001deg) in Firefox while the system-ui span grew from 43 to 43.0167px, and under
 * zoom 1.0001 in Chromium while the progress bar grew from 160 to 160.0156px. Not square, so a
 * quarter turn shows too.
 */
const REFERENCE_WIDTH = 1000;
const REFERENCE_HEIGHT = 100;

/**
 * The laid-out size of a box of REFERENCE_WIDTH × REFERENCE_HEIGHT CSS px in the probe root,
 * exactly as getBoundingClientRect measures it. Raw, neither a ratio nor rounded (ADR 0002): the
 * server derives the scale and decides with the record's devicePixelRatio whether the box is
 * unscaled. At identity the size can be off by up to 1/64px / devicePixelRatio and a float32 ulp,
 * because Chromium lays out in device pixels (1000.0000610351562 × 100.00000762939453 at 175%
 * display scaling); a larger difference shows zoom or a transform that scales, skews or rotates
 * the probes. A root scale too close to 1 hides in that tolerance (W1-contract §7). A translation does not
 * show: it leaves the box as it is and changes other sizes only by the rounding of their edges, so
 * the server compares sizes in whole layout units.
 */
export interface ProbeBox {
  readonly width: number;
  readonly height: number;
}

/**
 * The window's devicePixelRatio, which the gate on the reference box and the engines' layout units
 * depend on. Each record holds its own, read with its probes: a payload of a delta plan may come
 * without env.screen (review finding sdk-env-css-r6-1).
 */
export function readPixelRatio(scope: object): number | null {
  return finiteOrNull(readProp(scope, 'devicePixelRatio'));
}

/**
 * Measures the reference box in `root` and removes it again. It is 1000 × 100, within the tolerance
 * of ProbeBox, unless zoom or a transform on the root element scales, skews or rotates the probes;
 * probes read in any other box, their computed font sizes included (Firefox, WebKit), are not
 * comparable with unscaled readings. `null` when the box cannot be measured.
 */
export function measureProbeBox(document: Document, root: ShadowRoot): ProbeBox | null {
  const box = document.createElement('div');
  box.style.cssText = `display:block;width:${REFERENCE_WIDTH}px;height:${REFERENCE_HEIGHT}px`;
  root.appendChild(box);
  try {
    const rect = attempt(() => box.getBoundingClientRect());
    return rect.ok ? { width: rect.value.width, height: rect.value.height } : null;
  } finally {
    removeQuietly(box);
  }
}

/**
 * Whether the SDK's window is a frame: not its own top-level window. The reference box cannot see
 * zoom applied outside the SDK's own document. An embedding page's zoom on the frame changes the
 * probes' text and control geometry in Chromium and Firefox while CSS px boxes in the frame still
 * measure exactly, so geometry measured in a frame is not comparable. Reads `top`: page scripts can
 * replace `parent` ([Replaceable]) but not `top` ([LegacyUnforgeable]), and a WindowProxy compares
 * by identity across origins too. A detached frame (`top` is null) or an unreadable `top` counts as
 * framed.
 */
export function isFramed(scope: object): boolean {
  return readProp(scope, 'top') !== scope;
}
