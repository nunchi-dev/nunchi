import { readProp } from '../../core/read.js';
import { type JsValue, jsNumber } from '../_shared/jsvalue.js';
import type { ParamCollector } from '../_shared/util.js';
import { context2d, createCanvas } from './canvasSurface.js';

/** Fonts measured (registry `params.fonts`): generic families only, so no font is probed by name. */
export const METRIC_FONTS: readonly string[] = [
  '16px serif',
  '16px sans-serif',
  '16px monospace',
  '16px cursive',
  '16px fantasy',
  '16px system-ui',
  '16px math',
  '16px emoji',
];

/** Test strings (registry `params.texts`): Latin, Hangul, Han and kana, RTL, Indic and emoji. */
export const METRIC_TEXTS: readonly string[] = [
  'Cwm fjordbank gly',
  'mmMwWLliI0O&1',
  '눈치 다람쥐 똠 뷁',
  '漢字かなカナ',
  'العربية',
  'हिन्दी',
  '\u{1F603}\u{1F984}\u{1F9D1}‍\u{1F4BB}\u{1F1F0}\u{1F1F7}',
];

/** `TextMetrics` fields in the column order of `values` (registry `params.fields`). */
export const METRIC_FIELDS = [
  'width',
  'actualBoundingBoxLeft',
  'actualBoundingBoxRight',
  'actualBoundingBoxAscent',
  'actualBoundingBoxDescent',
  'fontBoundingBoxAscent',
  'fontBoundingBoxDescent',
  'emHeightAscent',
  'emHeightDescent',
  'hangingBaseline',
  'alphabeticBaseline',
  'ideographicBaseline',
] as const;

/** Raw value of render.text-metrics (catalog R2). */
export interface TextMetricsRaw {
  readonly fonts: readonly string[];
  /**
   * `context.font` read back after each assignment. An engine that rejects a font string keeps the
   * reset value `10px sans-serif`, so unsupported generic families (e.g. `math`) are visible.
   */
  readonly appliedFonts: readonly string[];
  readonly texts: readonly string[];
  readonly fields: readonly string[];
  /** `values[font][text][field]` (jsvalue); `null` where the engine does not expose the field. */
  readonly values: ReadonlyArray<ReadonlyArray<ReadonlyArray<JsValue>>>;
}

const RESET_FONT = '10px sans-serif';

/** Registry `params` of render.text-metrics. */
export const TEXT_METRICS_PARAMS = Object.freeze({
  fonts: METRIC_FONTS,
  texts: METRIC_TEXTS,
  fields: METRIC_FIELDS,
  resetFont: RESET_FONT,
});

export const textMetricsCollector: ParamCollector<TextMetricsRaw> = {
  id: 'render.text-metrics',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 1000,
  params: TEXT_METRICS_PARAMS,
  supports: (env) => createCanvas(env.global, 1, 1) !== null,
  async collect({ env }) {
    const canvas = createCanvas(env.global, 1, 1);
    const context = canvas ? context2d(canvas) : null;
    if (!context) throw new Error('2d context is not available');
    const appliedFonts: string[] = [];
    const values = METRIC_FONTS.map((font) => {
      context.font = RESET_FONT;
      context.font = font;
      appliedFonts.push(context.font);
      return METRIC_TEXTS.map((text) => {
        const metrics = context.measureText(text);
        return METRIC_FIELDS.map((field) => jsNumber(readProp(metrics, field)));
      });
    });
    return {
      fonts: METRIC_FONTS,
      appliedFonts,
      texts: METRIC_TEXTS,
      fields: METRIC_FIELDS,
      values,
    };
  },
};
