import { attempt, documentOf, hasMethod, removeQuietly } from '../../core/probe.js';
import { readProp } from '../../core/read.js';

/**
 * Inline style of the probe host. `all: initial` stops the page's inherited styles (font,
 * spacing, text-transform, colour) at the host. `font-size: medium` follows it because WebKit gives
 * the host the 16px of `all: initial` as a fixed size, not as the `medium` keyword, when the page
 * sets an absolute font size on html or body; a monospace span then keeps 16px instead of its own
 * default size (13px). `all` leaves `direction` and `unicode-bidi` alone, so the host resets them
 * too: right-to-left text changes the width of WebKit's inputs. Every declaration is !important
 * because an important inline declaration beats any page rule that matches the host, important
 * ones included.
 */
const HOST_STYLE = [
  'all:initial',
  'font-size:medium',
  'direction:ltr',
  'unicode-bidi:normal',
  'position:absolute',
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
 * show the engine's defaults whatever page embeds the SDK. `build` must be synchronous: the host
 * never outlives one task, so it is never rendered.
 *
 * The host is a child of the root element, not of body. `all: initial` resets the host's own
 * `zoom` and transform, but those of an ancestor scale everything below it, and pages set them on
 * body (scaled dashboards, zoom extensions). On the root element they still reach the probes, also
 * inside a same-origin iframe: Chromium and Firefox lay its content out at the zoomed scale (form
 * controls and line heights come out different), and WebKit scales it by the inverse. The geometry
 * collectors therefore record `measureProbeScale`.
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

/** CSS size of the reference box. Not square, so a quarter turn shows as a scale too. */
const REFERENCE_WIDTH = 100;
const REFERENCE_HEIGHT = 50;

/**
 * How much zoom or transforms scale the probes: the laid-out size of a box of REFERENCE_WIDTH ×
 * REFERENCE_HEIGHT CSS px in the probe root, divided by that size (rounded to 4 decimals).
 */
export interface ProbeScale {
  readonly x: number;
  readonly y: number;
}

const ratio = (measured: number, size: number) => Math.round((measured / size) * 10_000) / 10_000;

/**
 * Measures the scale of the probes in `root` with a reference box that it removes again. Both
 * ratios are 1 unless zoom or a transform on the root element reaches the probes; geometry measured
 * at another scale is not comparable with unscaled readings. `null` when the box cannot be
 * measured.
 */
export function measureProbeScale(document: Document, root: ShadowRoot): ProbeScale | null {
  const box = document.createElement('div');
  box.style.cssText = `display:block;width:${REFERENCE_WIDTH}px;height:${REFERENCE_HEIGHT}px`;
  root.appendChild(box);
  try {
    const rect = attempt(() => box.getBoundingClientRect());
    return rect.ok
      ? {
          x: ratio(rect.value.width, REFERENCE_WIDTH),
          y: ratio(rect.value.height, REFERENCE_HEIGHT),
        }
      : null;
  } finally {
    removeQuietly(box);
  }
}
