import { finiteOrNull, type ParamCollector } from '../_shared/util.js';
import { createMeasuringArea, hasDocument, relativeRect } from './isolation.js';

type Tuple = ReadonlyArray<number | null>;

/** Emoji measured one by one (FP Pro and Signifyd collect emoji bounding boxes). */
export const RECT_EMOJI: readonly string[] = [
  '\u{1F603}',
  '\u{1F984}',
  '\u{1F9D1}‍\u{1F4BB}',
  '\u{1FAE0}',
  '\u{1FAE8}',
  '\u{1FAE9}',
  '\u{1F1F0}\u{1F1F7}',
  '\u{1F44D}\u{1F3FD}',
  '❤️',
  '☺',
];

/** Fixed markup (registry `params.markup` version 1): transforms, sub-pixel boxes, wrapping text, SVG. */
const MARKUP = `
<div style="position:relative;width:600px;height:400px;font:16px/1.25 serif;color:#000">
  <div data-id="transformed" style="position:absolute;left:10.3px;top:5.7px;width:33.33px;height:21.7px;transform:rotate(13.1deg) scale(1.13) skewX(3deg);background:#000"></div>
  <div style="position:absolute;left:0;top:60px;width:93px;font:15px sans-serif"><span data-id="inline">Cwm fjordbank gly 눈치 다람쥐 漢字 العربية 0.5em</span></div>
  <div data-id="subpixel" style="position:absolute;left:120.6px;top:61.25px;width:33.333%;padding:0.7px;border:0.3px solid #000;font-size:13.37px;line-height:1.137">sub-pixel</div>
  <div data-id="emoji" style="position:absolute;left:0;top:170px;font:24px sans-serif;white-space:nowrap"></div>
  <svg data-id="svg" width="400" height="120" viewBox="0 0 400 120" style="position:absolute;left:0;top:220px">
    <text data-id="svg-text" x="4.5" y="40" font-family="serif" font-size="17.5">Cwm fjordbank gly 눈치 \u{1F603}</text>
    <path data-id="svg-path" d="M10 80 C 40 10, 65 10, 95 80 S 150 150, 180 80 Q 230 20 280 90 A 30 50 -45 0 1 350 100" fill="none" stroke="#000"></path>
    <g transform="rotate(7) skewX(4)"><rect data-id="svg-rect" x="300.3" y="10.7" width="40.25" height="20.5"></rect></g>
  </svg>
</div>`;

/** `getExtentOfChar` indices: C, f, k, 눈, 치 and the emoji of the SVG text. */
export const EXTENT_CHARS: readonly number[] = [0, 4, 12, 18, 19, 21];

/** Raw value of render.domrect-svg (catalog R3). Rects are `[x, y, width, height]` relative to the area. */
export interface DomRectSvgRaw {
  readonly transformed: { readonly bounding: Tuple; readonly clientRects: readonly Tuple[] };
  /** One rect per line fragment of a wrapping inline element. */
  readonly inlineClientRects: readonly Tuple[];
  readonly range: { readonly bounding: Tuple; readonly clientRects: readonly Tuple[] };
  readonly subpixel: Tuple;
  /** `[width, height]` of each emoji in `RECT_EMOJI`. */
  readonly emoji: readonly Tuple[];
  readonly svg: {
    readonly textBBox: Tuple | null;
    readonly computedTextLength: number | null;
    readonly subStringLength: number | null;
    readonly numberOfChars: number | null;
    readonly extentOfChar: readonly (Tuple | null)[];
    readonly pathLength: number | null;
    readonly pointAtLength: Tuple | null;
    readonly rectBBox: Tuple | null;
    readonly rectBounding: Tuple | null;
    readonly textBounding: Tuple | null;
  };
}

/**
 * Puts the markup into the measuring area with its styles set through the CSSOM. Parsed `style`
 * attributes would be the same on most pages, but a page whose Content Security Policy allows no
 * inline styles drops them, and the collector would measure something else there.
 */
function place(root: Element | ShadowRoot): void {
  root.innerHTML = MARKUP.replaceAll(' style="', ' data-style="');
  for (const element of root.querySelectorAll<HTMLElement | SVGElement>('[data-style]')) {
    element.style.cssText = element.getAttribute('data-style') ?? '';
    element.removeAttribute('data-style');
  }
}

const finite = (values: readonly number[]): Tuple => values.map(finiteOrNull);
const box = (rect: { x: number; y: number; width: number; height: number }): Tuple =>
  finite([rect.x, rect.y, rect.width, rect.height]);

function attempt<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** Registry `params` of render.domrect-svg. */
export const DOMRECT_PARAMS = Object.freeze({
  markup: MARKUP,
  emoji: RECT_EMOJI,
  extentChars: EXTENT_CHARS,
});

export const domRectSvgCollector: ParamCollector<DomRectSvgRaw> = {
  id: 'render.domrect-svg',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  params: DOMRECT_PARAMS,
  supports: (env) => hasDocument(env.global),
  async collect({ env }) {
    const area = createMeasuringArea(env.global);
    if (!area) throw new Error('document is not available');
    try {
      place(area.root);
      const find = <T extends Element>(id: string) =>
        area.root.querySelector(`[data-id="${id}"]`) as T | null;
      const emojiRow = find<HTMLElement>('emoji');
      const emojiSpans = RECT_EMOJI.map((text) => {
        const span = area.document.createElement('span');
        span.textContent = text;
        emojiRow?.appendChild(span);
        return span;
      });
      const origin = area.origin();
      const relative = (rect: DOMRectReadOnly) => finite(relativeRect(rect, origin));
      const rects = (list: DOMRectList) => Array.from(list, relative);

      const transformed = find<HTMLElement>('transformed');
      const inline = find<HTMLElement>('inline');
      const range = area.document.createRange();
      if (inline?.firstChild) range.selectNodeContents(inline.firstChild);
      const text = find<SVGTextElement>('svg-text');
      const path = find<SVGPathElement>('svg-path');
      const rect = find<SVGRectElement>('svg-rect');
      const subpixel = find<HTMLElement>('subpixel');

      return {
        transformed: {
          bounding: transformed ? relative(transformed.getBoundingClientRect()) : [],
          clientRects: transformed ? rects(transformed.getClientRects()) : [],
        },
        inlineClientRects: inline ? rects(inline.getClientRects()) : [],
        range: {
          bounding: relative(range.getBoundingClientRect()),
          clientRects: rects(range.getClientRects()),
        },
        subpixel: subpixel ? relative(subpixel.getBoundingClientRect()) : [],
        emoji: emojiSpans.map((span) => {
          const { width, height } = span.getBoundingClientRect();
          return finite([width, height]);
        }),
        svg: {
          textBBox: attempt(() => (text ? box(text.getBBox()) : null)),
          computedTextLength: attempt(() => finiteOrNull(text?.getComputedTextLength())),
          subStringLength: attempt(() => finiteOrNull(text?.getSubStringLength(0, 9))),
          numberOfChars: attempt(() => finiteOrNull(text?.getNumberOfChars())),
          extentOfChar: EXTENT_CHARS.map((index) =>
            attempt(() => (text ? box(text.getExtentOfChar(index)) : null)),
          ),
          pathLength: attempt(() => finiteOrNull(path?.getTotalLength())),
          pointAtLength: attempt(() => {
            const point = path?.getPointAtLength(100);
            return point ? finite([point.x, point.y]) : null;
          }),
          rectBBox: attempt(() => (rect ? box(rect.getBBox()) : null)),
          rectBounding: attempt(() => (rect ? relative(rect.getBoundingClientRect()) : null)),
          textBounding: attempt(() => (text ? relative(text.getBoundingClientRect()) : null)),
        },
      };
    } finally {
      area.remove();
    }
  },
};
