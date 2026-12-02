import type { CollectContext } from '../../core/types.js';
import { type JsValue, jsNumber } from '../_shared/jsvalue.js';
import { isGecko, type ParamCollector, yieldToPage } from '../_shared/util.js';
import {
  BASE_FONTS,
  CLIENTJS_FONTS,
  clientjsFontProbes,
  type FpjsPreferences,
  fpjsFontPreferences,
  fpjsFontProbes,
  type MeasureProbeSet,
  type OffsetProbeSet,
  PREFERENCE_CONTAINER_WIDTH,
  PREFERENCE_PRESETS,
  PREFERENCE_TEXT,
  type SpanSize,
  THUMBMARK_FONTS,
  thumbmarkFontProbes,
} from './fontLibraries.js';
import { candidateFonts, FPJS_FONTS } from './fontLists.js';
import { fpjsEngine } from './fpjs.js';
import { createMeasuringArea, hasDocument } from './isolation.js';

/** W2's own probe: FingerprintJS's span method in a style-isolated area, over 341 candidates. */
export const NUNCHI_PROBE = Object.freeze({
  testString: 'mmMwWLliI0O&1',
  textSize: '48px',
});

/** Families measured per layout pass by W2's own probe. */
export const FONT_CHUNK = 8;

/**
 * Families that Firefox hides at its standard font-visibility level ("blocked at visibility level
 * 3 (requires 4)"). Requesting one logs a console warning, and the measurement would equal the
 * fallback anyway, so Gecko skips them in every probe set and reports them as `skipped` (plan
 * §7.5). Under ETP Strict or private browsing Firefox lowers the level and warns for every blocked
 * installed font: inherent to any font probe.
 */
export const GECKO_HIDDEN_FONTS: readonly string[] = ['Gill Sans'];

/** Raw value of render.fonts (catalog R4), version 2: measurements, never verdicts. */
export interface FontsRaw {
  readonly probeSets: {
    /** W2's candidate list in an isolated measuring area (page styles do not apply). */
    readonly nunchi: OffsetProbeSet;
    /** FingerprintJS `getFonts` (W9 adapter input). */
    readonly 'fpjs-52': OffsetProbeSet;
    /** ThumbmarkJS `getFontMetrics`; `null` without a canvas 2D context in the frame. */
    readonly 'thumbmark-90': MeasureProbeSet | null;
    /** ClientJS `fontdetect.js` in the page body. */
    readonly clientjs: OffsetProbeSet;
  };
  readonly preferences: {
    /** FingerprintJS preset widths in W2's isolated area, without zoom compensation (jsvalue). */
    readonly nunchi: Readonly<Record<string, JsValue>>;
    /** FingerprintJS `getFontPreferences` in its own frame (W9 adapter input). */
    readonly fpjs: FpjsPreferences;
  };
}

/** Registry `params` of render.fonts: every list inline (W9 decision), in probe order. */
export const FONTS_PARAMS = Object.freeze({
  baseFonts: BASE_FONTS,
  probeSets: {
    nunchi: { method: 'isolated-offset', ...NUNCHI_PROBE, fonts: candidateFonts() },
    'fpjs-52': {
      method: 'fpjs-iframe-offset',
      testString: 'mmMwWLliI0O&1',
      textSize: '48px',
      fonts: FPJS_FONTS,
    },
    'thumbmark-90': {
      method: 'thumbmark-canvas-measure',
      testString: 'WwMmLli0Oo',
      textSize: '72px',
      fonts: THUMBMARK_FONTS,
    },
    clientjs: {
      method: 'clientjs-document-offset',
      testString: 'mmmmmmmmmmlli',
      textSize: '72px',
      fonts: CLIENTJS_FONTS,
    },
  },
  preferences: {
    text: PREFERENCE_TEXT,
    containerWidth: PREFERENCE_CONTAINER_WIDTH,
    presets: PREFERENCE_PRESETS,
  },
  geckoHiddenFonts: GECKO_HIDDEN_FONTS,
});

const quoted = (family: string) => `'${family.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * W2's own probe set and preferences in one isolated measuring area. Font lookups are slow in some
 * engines (3–4 s for the whole list on a cold Firefox start), so families are measured in chunks
 * with a yield in between: one layout pass per chunk and no long task. Every span is positioned
 * at the origin, so chunking cannot change any measurement.
 */
async function nunchiProbes(
  ctx: CollectContext,
  hidden: readonly string[],
): Promise<{ set: OffsetProbeSet; preferences: Record<string, JsValue> }> {
  const area = createMeasuringArea(ctx.env.global, PREFERENCE_CONTAINER_WIDTH);
  if (!area) throw new Error('document is not available');
  try {
    const doc = area.document;
    const holder = doc.createElement('div');
    holder.style.cssText = `position: relative; font-size: ${NUNCHI_PROBE.textSize}`;
    area.root.appendChild(holder);
    const span = (fontFamily: string) => {
      const element = doc.createElement('span');
      element.style.cssText = 'position: absolute; top: 0; left: 0; white-space: nowrap';
      element.style.fontFamily = fontFamily;
      element.textContent = NUNCHI_PROBE.testString;
      holder.appendChild(element);
      return element;
    };
    const size = (element: HTMLElement): SpanSize => [element.offsetWidth, element.offsetHeight];
    const baseSpans = BASE_FONTS.map((base) => span(base));

    const preferenceHost = doc.createElement('div');
    preferenceHost.style.cssText = `position: relative; width: ${PREFERENCE_CONTAINER_WIDTH}px`;
    area.root.appendChild(preferenceHost);
    const presetSpans = Object.entries(PREFERENCE_PRESETS).map(([name, style]) => {
      const element = doc.createElement('span');
      element.style.whiteSpace = 'nowrap';
      for (const [property, value] of Object.entries(style))
        element.style.setProperty(property, value);
      element.textContent = PREFERENCE_TEXT;
      preferenceHost.append(doc.createElement('br'), element);
      return [name, element] as const;
    });

    const baseline = Object.fromEntries(
      BASE_FONTS.map((base, i) => [base, size(baseSpans[i] as HTMLElement)]),
    );
    const preferences = Object.fromEntries(
      presetSpans.map(([name, element]) => [name, jsNumber(element.getBoundingClientRect().width)]),
    );

    const candidates = candidateFonts();
    const probed = candidates.filter((family) => !hidden.includes(family));
    const fonts: Record<string, SpanSize[]> = {};
    for (let start = 0; start < probed.length; start += FONT_CHUNK) {
      await yieldToPage();
      if (ctx.signal.aborted) throw new Error('render.fonts was aborted');
      const chunk = probed
        .slice(start, start + FONT_CHUNK)
        .map((family) => [family, BASE_FONTS.map((b) => span(`${quoted(family)}, ${b}`))] as const);
      for (const [family, spans] of chunk) {
        fonts[family] = spans.map(size);
        for (const element of spans) element.remove();
      }
    }
    return {
      set: {
        method: 'isolated-offset',
        baseline,
        fonts,
        skipped: candidates.filter((family) => hidden.includes(family)),
      },
      preferences,
    };
  } finally {
    area.remove();
  }
}

export const fontsCollector: ParamCollector<FontsRaw> = {
  id: 'render.fonts',
  version: 2,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  timeoutMs: 8000,
  params: FONTS_PARAMS,
  supports: (env) => hasDocument(env.global),
  async collect(ctx) {
    const { global } = ctx.env;
    const hidden = isGecko(global) ? GECKO_HIDDEN_FONTS : [];
    const own = await nunchiProbes(ctx, hidden);
    const fpjs = await fpjsFontProbes(global, ctx.signal, hidden);
    const thumbmark = thumbmarkFontProbes(global, hidden);
    await yieldToPage();
    const clientjs = await clientjsFontProbes(global, ctx.signal, hidden);
    const preferences = await fpjsFontPreferences(global, ctx.signal, fpjsEngine(global));
    return {
      probeSets: { nunchi: own.set, 'fpjs-52': fpjs, 'thumbmark-90': thumbmark, clientjs },
      preferences: { nunchi: own.preferences, fpjs: preferences },
    };
  },
};
