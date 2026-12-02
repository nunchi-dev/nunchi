import { readProp } from '../../core/read.js';
import { type JsValue, jsNumber } from '../_shared/jsvalue.js';
import { yieldToPage } from '../_shared/util.js';
import { FPJS_FONTS } from './fontLists.js';
import { type FpjsEngine, withIframe } from './fpjs.js';

/**
 * Font probes of the libraries W9's adapters recompute (docs/proposals/W9-contract.md §2), each
 * mirrored step by step and recording measurements instead of verdicts: FingerprintJS 5.3.0
 * `getFonts` and `getFontPreferences` (MIT, Copyright (c) 2025 FingerprintJS, Inc), ThumbmarkJS
 * 1.13.0 `getFontMetrics` (MIT, Copyright (c) 2024 Ilkka) and ClientJS 0.2.1 `fontdetect.js`
 * (Apache-2.0). Families listed in `hidden` are not requested (see `GECKO_HIDDEN_FONTS`) and are
 * reported as `skipped`.
 */

export const BASE_FONTS = ['monospace', 'sans-serif', 'serif'] as const;

/** `[offsetWidth, offsetHeight]` of a probe span. */
export type SpanSize = readonly [width: number, height: number];

/** Layout-based probe set: sizes per base family, and per family with each base as fallback. */
export interface OffsetProbeSet {
  readonly method: string;
  readonly baseline: Readonly<Record<string, SpanSize>>;
  readonly fonts: Readonly<Record<string, readonly SpanSize[]>>;
  readonly skipped: readonly string[];
}

/** ThumbmarkJS probe set: `measureText` widths (jsvalue). */
export interface MeasureProbeSet {
  readonly method: 'thumbmark-canvas-measure';
  readonly baseline: Readonly<Record<string, JsValue>>;
  readonly fonts: Readonly<Record<string, JsValue>>;
  readonly skipped: readonly string[];
}

/** FingerprintJS font preferences: raw widths, the frame's devicePixelRatio and the zoom used. */
export interface FpjsPreferences {
  readonly method: 'fpjs-natural-fonts';
  /** `1/devicePixelRatio` on Chromium, `reset` on WebKit, `null` elsewhere (FingerprintJS rule). */
  readonly zoom: string | null;
  readonly devicePixelRatio: JsValue;
  readonly widths: Readonly<Record<string, JsValue>>;
}

/** FingerprintJS `getFontPreferences` presets: CSS overrides of each probe span. */
export const PREFERENCE_PRESETS: Readonly<Record<string, Readonly<Record<string, string>>>> =
  Object.freeze({
    default: {},
    apple: { font: '-apple-system-body' },
    serif: { 'font-family': 'serif' },
    sans: { 'font-family': 'sans-serif' },
    mono: { 'font-family': 'monospace' },
    min: { 'font-size': '1px' },
    system: { 'font-family': 'system-ui' },
  });
export const PREFERENCE_TEXT = 'mmMwWLliI0fiflO&1';
export const PREFERENCE_CONTAINER_WIDTH = 4000;

/** Families measured per task by the ClientJS probe, which forces a page layout per span. */
export const CLIENTJS_CHUNK = 16;

/** ThumbmarkJS 1.13.0 `getFontMetrics` font list (89 names), in its order. */
export const THUMBMARK_FONTS: readonly string[] = [
  'Arial',
  'Arial Black',
  'Arial Narrow',
  'Arial Rounded MT',
  'Arimo',
  'Archivo',
  'Barlow',
  'Bebas Neue',
  'Bitter',
  'Bookman',
  'Calibri',
  'Cabin',
  'Candara',
  'Century',
  'Century Gothic',
  'Comic Sans MS',
  'Constantia',
  'Courier',
  'Courier New',
  'Crimson Text',
  'DM Mono',
  'DM Sans',
  'DM Serif Display',
  'DM Serif Text',
  'Dosis',
  'Droid Sans',
  'Exo',
  'Fira Code',
  'Fira Sans',
  'Franklin Gothic Medium',
  'Garamond',
  'Geneva',
  'Georgia',
  'Gill Sans',
  'Helvetica',
  'Impact',
  'Inconsolata',
  'Indie Flower',
  'Inter',
  'Josefin Sans',
  'Karla',
  'Lato',
  'Lexend',
  'Lucida Bright',
  'Lucida Console',
  'Lucida Sans Unicode',
  'Manrope',
  'Merriweather',
  'Merriweather Sans',
  'Montserrat',
  'Myriad',
  'Noto Sans',
  'Nunito',
  'Nunito Sans',
  'Open Sans',
  'Optima',
  'Orbitron',
  'Oswald',
  'Pacifico',
  'Palatino',
  'Perpetua',
  'PT Sans',
  'PT Serif',
  'Poppins',
  'Prompt',
  'Public Sans',
  'Quicksand',
  'Rajdhani',
  'Recursive',
  'Roboto',
  'Roboto Condensed',
  'Rockwell',
  'Rubik',
  'Segoe Print',
  'Segoe Script',
  'Segoe UI',
  'Sora',
  'Source Sans Pro',
  'Space Mono',
  'Tahoma',
  'Taviraj',
  'Times',
  'Times New Roman',
  'Titillium Web',
  'Trebuchet MS',
  'Ubuntu',
  'Varela Round',
  'Verdana',
  'Work Sans',
];

/** ClientJS 0.2.1 `getFonts` font list (231 names), in its order. */
export const CLIENTJS_FONTS: readonly string[] = [
  'Abadi MT Condensed Light',
  'Adobe Fangsong Std',
  'Adobe Hebrew',
  'Adobe Ming Std',
  'Agency FB',
  'Aharoni',
  'Andalus',
  'Angsana New',
  'AngsanaUPC',
  'Aparajita',
  'Arab',
  'Arabic Transparent',
  'Arabic Typesetting',
  'Arial Baltic',
  'Arial Black',
  'Arial CE',
  'Arial CYR',
  'Arial Greek',
  'Arial TUR',
  'Arial',
  'Batang',
  'BatangChe',
  'Bauhaus 93',
  'Bell MT',
  'Bitstream Vera Serif',
  'Bodoni MT',
  'Bookman Old Style',
  'Braggadocio',
  'Broadway',
  'Browallia New',
  'BrowalliaUPC',
  'Calibri Light',
  'Calibri',
  'Californian FB',
  'Cambria Math',
  'Cambria',
  'Candara',
  'Castellar',
  'Casual',
  'Centaur',
  'Century Gothic',
  'Chalkduster',
  'Colonna MT',
  'Comic Sans MS',
  'Consolas',
  'Constantia',
  'Copperplate Gothic Light',
  'Corbel',
  'Cordia New',
  'CordiaUPC',
  'Courier New Baltic',
  'Courier New CE',
  'Courier New CYR',
  'Courier New Greek',
  'Courier New TUR',
  'Courier New',
  'DFKai-SB',
  'DaunPenh',
  'David',
  'DejaVu LGC Sans Mono',
  'Desdemona',
  'DilleniaUPC',
  'DokChampa',
  'Dotum',
  'DotumChe',
  'Ebrima',
  'Engravers MT',
  'Eras Bold ITC',
  'Estrangelo Edessa',
  'EucrosiaUPC',
  'Euphemia',
  'Eurostile',
  'FangSong',
  'Forte',
  'FrankRuehl',
  'Franklin Gothic Heavy',
  'Franklin Gothic Medium',
  'FreesiaUPC',
  'French Script MT',
  'Gabriola',
  'Gautami',
  'Georgia',
  'Gigi',
  'Gisha',
  'Goudy Old Style',
  'Gulim',
  'GulimChe',
  'GungSeo',
  'Gungsuh',
  'GungsuhChe',
  'Haettenschweiler',
  'Harrington',
  'Hei S',
  'HeiT',
  'Heisei Kaku Gothic',
  'Hiragino Sans GB',
  'Impact',
  'Informal Roman',
  'IrisUPC',
  'Iskoola Pota',
  'JasmineUPC',
  'KacstOne',
  'KaiTi',
  'Kalinga',
  'Kartika',
  'Khmer UI',
  'Kino MT',
  'KodchiangUPC',
  'Kokila',
  'Kozuka Gothic Pr6N',
  'Lao UI',
  'Latha',
  'Leelawadee',
  'Levenim MT',
  'LilyUPC',
  'Lohit Gujarati',
  'Loma',
  'Lucida Bright',
  'Lucida Console',
  'Lucida Fax',
  'Lucida Sans Unicode',
  'MS Gothic',
  'MS Mincho',
  'MS PGothic',
  'MS PMincho',
  'MS Reference Sans Serif',
  'MS UI Gothic',
  'MV Boli',
  'Magneto',
  'Malgun Gothic',
  'Mangal',
  'Marlett',
  'Matura MT Script Capitals',
  'Meiryo UI',
  'Meiryo',
  'Menlo',
  'Microsoft Himalaya',
  'Microsoft JhengHei',
  'Microsoft New Tai Lue',
  'Microsoft PhagsPa',
  'Microsoft Sans Serif',
  'Microsoft Tai Le',
  'Microsoft Uighur',
  'Microsoft YaHei',
  'Microsoft Yi Baiti',
  'MingLiU',
  'MingLiU-ExtB',
  'MingLiU_HKSCS',
  'MingLiU_HKSCS-ExtB',
  'Miriam Fixed',
  'Miriam',
  'Mongolian Baiti',
  'MoolBoran',
  'NSimSun',
  'Narkisim',
  'News Gothic MT',
  'Niagara Solid',
  'Nyala',
  'PMingLiU',
  'PMingLiU-ExtB',
  'Palace Script MT',
  'Palatino Linotype',
  'Papyrus',
  'Perpetua',
  'Plantagenet Cherokee',
  'Playbill',
  'Prelude Bold',
  'Prelude Condensed Bold',
  'Prelude Condensed Medium',
  'Prelude Medium',
  'PreludeCompressedWGL Black',
  'PreludeCompressedWGL Bold',
  'PreludeCompressedWGL Light',
  'PreludeCompressedWGL Medium',
  'PreludeCondensedWGL Black',
  'PreludeCondensedWGL Bold',
  'PreludeCondensedWGL Light',
  'PreludeCondensedWGL Medium',
  'PreludeWGL Black',
  'PreludeWGL Bold',
  'PreludeWGL Light',
  'PreludeWGL Medium',
  'Raavi',
  'Rachana',
  'Rockwell',
  'Rod',
  'Sakkal Majalla',
  'Sawasdee',
  'Script MT Bold',
  'Segoe Print',
  'Segoe Script',
  'Segoe UI Light',
  'Segoe UI Semibold',
  'Segoe UI Symbol',
  'Segoe UI',
  'Shonar Bangla',
  'Showcard Gothic',
  'Shruti',
  'SimHei',
  'SimSun',
  'SimSun-ExtB',
  'Simplified Arabic Fixed',
  'Simplified Arabic',
  'Snap ITC',
  'Sylfaen',
  'Symbol',
  'Tahoma',
  'Times New Roman Baltic',
  'Times New Roman CE',
  'Times New Roman CYR',
  'Times New Roman Greek',
  'Times New Roman TUR',
  'Times New Roman',
  'TlwgMono',
  'Traditional Arabic',
  'Trebuchet MS',
  'Tunga',
  'Tw Cen MT Condensed Extra Bold',
  'Ubuntu',
  'Umpush',
  'Univers',
  'Utopia',
  'Utsaah',
  'Vani',
  'Verdana',
  'Vijaya',
  'Vladimir Script',
  'Vrinda',
  'Webdings',
  'Wide Latin',
  'Wingdings',
];
const split = (families: readonly string[], hidden: readonly string[]) => ({
  probed: families.filter((family) => !hidden.includes(family)),
  skipped: families.filter((family) => hidden.includes(family)),
});

const spanSize = (span: HTMLElement): SpanSize => [span.offsetWidth, span.offsetHeight];

/** FingerprintJS `getFonts`: 48px spans in a hidden iframe, all measured in one layout pass. */
export function fpjsFontProbes(
  global: object,
  signal: AbortSignal,
  hidden: readonly string[],
): Promise<OffsetProbeSet> {
  const { probed, skipped } = split(FPJS_FONTS, hidden);
  return withIframe(global, signal, (_frame, frameWindow) => {
    const doc = frameWindow.document;
    const holder = doc.body;
    holder.style.fontSize = '48px';
    const container = doc.createElement('div');
    container.style.setProperty('visibility', 'hidden', 'important');
    const createSpan = (fontFamily: string) => {
      const span = doc.createElement('span');
      const { style } = span;
      style.position = 'absolute';
      style.top = '0';
      style.left = '0';
      style.fontFamily = fontFamily;
      span.textContent = 'mmMwWLliI0O&1';
      container.appendChild(span);
      return span;
    };
    const baseSpans = BASE_FONTS.map(createSpan);
    const fontSpans = probed.map((font) =>
      BASE_FONTS.map((base) => createSpan(`'${font}',${base}`)),
    );
    holder.appendChild(container);
    return {
      method: 'fpjs-iframe-offset',
      baseline: Object.fromEntries(
        BASE_FONTS.map((base, i) => [base, spanSize(baseSpans[i] as HTMLElement)]),
      ),
      fonts: Object.fromEntries(
        probed.map((font, i) => [font, (fontSpans[i] ?? []).map(spanSize)]),
      ),
      skipped,
    };
  });
}

/**
 * ThumbmarkJS `getFontMetrics`: `measureText('WwMmLli0Oo')` at 72px on a canvas of an about:blank
 * iframe. ThumbmarkJS removes the frame in a later task; here it is removed before returning.
 */
export function thumbmarkFontProbes(
  global: object,
  hidden: readonly string[],
): MeasureProbeSet | null {
  const { probed, skipped } = split(THUMBMARK_FONTS, hidden);
  const doc = readProp(global, 'document') as Document;
  const iframe = doc.createElement('iframe');
  iframe.setAttribute('frameBorder', '0');
  const { style } = iframe;
  style.setProperty('position', 'fixed');
  style.setProperty('display', 'block', 'important');
  style.setProperty('visibility', 'visible');
  style.setProperty('border', '0');
  style.setProperty('opacity', '0');
  iframe.src = 'about:blank';
  doc.body.appendChild(iframe);
  try {
    const frameDocument = iframe.contentDocument ?? iframe.contentWindow?.document;
    const context = frameDocument?.createElement('canvas').getContext('2d');
    if (!context) return null;
    const measure = (font: string): JsValue => {
      context.font = `72px ${font}`;
      return jsNumber(context.measureText('WwMmLli0Oo').width);
    };
    return {
      method: 'thumbmark-canvas-measure',
      baseline: Object.fromEntries(BASE_FONTS.map((base) => [base, measure(base)])),
      fonts: Object.fromEntries(probed.map((font) => [font, measure(font)])),
      skipped,
    };
  } finally {
    iframe.remove();
  }
}

/**
 * ClientJS `fontdetect.js`: one 72px span appended to the page's own body for each measurement and
 * removed right after (page styles apply, as in ClientJS). The span never stays in the page across
 * the yields between chunks.
 */
export async function clientjsFontProbes(
  global: object,
  signal: AbortSignal,
  hidden: readonly string[],
): Promise<OffsetProbeSet> {
  const { probed, skipped } = split(CLIENTJS_FONTS, hidden);
  const doc = readProp(global, 'document') as Document;
  const body = doc.getElementsByTagName('body')[0];
  if (!body) throw new Error('document.body is not available');
  const span = doc.createElement('span');
  span.style.fontSize = '72px';
  span.textContent = 'mmmmmmmmmmlli';
  const measure = (family: string): SpanSize => {
    span.style.fontFamily = family;
    body.appendChild(span);
    const size = spanSize(span);
    body.removeChild(span);
    return size;
  };
  const baseline = Object.fromEntries(BASE_FONTS.map((base) => [base, measure(base)]));
  const fonts: Record<string, SpanSize[]> = {};
  for (let i = 0; i < probed.length; i++) {
    if (i > 0 && i % CLIENTJS_CHUNK === 0) {
      await yieldToPage();
      if (signal.aborted) throw new Error('the ClientJS font probe was aborted');
    }
    const font = probed[i] as string;
    fonts[font] = BASE_FONTS.map((base) => measure(`${font},${base}`));
  }
  return { method: 'clientjs-document-offset', baseline, fonts, skipped };
}

/**
 * FingerprintJS `getFontPreferences` inside `withNaturalFonts`: an iframe with a 4000px body, text
 * size adjustment off and FingerprintJS's zoom compensation; widths from `getBoundingClientRect`.
 */
export function fpjsFontPreferences(
  global: object,
  signal: AbortSignal,
  engine: FpjsEngine,
): Promise<FpjsPreferences> {
  return withIframe(
    global,
    signal,
    (_frame, frameWindow) => {
      const frameDocument = frameWindow.document;
      const body = frameDocument.body;
      const bodyStyle = body.style;
      bodyStyle.width = `${PREFERENCE_CONTAINER_WIDTH}px`;
      bodyStyle.setProperty('-webkit-text-size-adjust', 'none');
      bodyStyle.setProperty('text-size-adjust', 'none');
      let zoom: string | null = null;
      if (engine.chromium) zoom = `${1 / frameWindow.devicePixelRatio}`;
      else if (engine.webkit) zoom = 'reset';
      if (zoom !== null) bodyStyle.setProperty('zoom', zoom);
      const lines = frameDocument.createElement('div');
      lines.textContent = Array.from(
        { length: (PREFERENCE_CONTAINER_WIDTH / 20) << 0 },
        () => 'word',
      ).join(' ');
      body.appendChild(lines);
      const elements: Array<readonly [string, HTMLElement]> = [];
      for (const [key, presetStyle] of Object.entries(PREFERENCE_PRESETS)) {
        const element = frameDocument.createElement('span');
        element.textContent = PREFERENCE_TEXT;
        element.style.whiteSpace = 'nowrap';
        for (const [name, value] of Object.entries(presetStyle))
          element.style.setProperty(name, value);
        elements.push([key, element]);
        body.append(frameDocument.createElement('br'), element);
      }
      return {
        method: 'fpjs-natural-fonts',
        zoom,
        devicePixelRatio: jsNumber(frameWindow.devicePixelRatio),
        widths: Object.fromEntries(
          elements.map(([key, element]) => [key, jsNumber(element.getBoundingClientRect().width)]),
        ),
      };
    },
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">',
  );
}
