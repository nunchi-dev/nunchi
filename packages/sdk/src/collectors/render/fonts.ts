import type { Collector } from '../../core/types.js';
import { finiteOrNull, isGecko, yieldToPage } from '../_shared/util.js';
import { candidateFonts } from './fontLists.js';
import { createMeasuringArea, hasDocument } from './isolation.js';

/** FingerprintJS detection method (fonts.ts, MIT): fallback widths and heights per base family. */
export const FONT_PROBE = Object.freeze({
  testString: 'mmMwWLliI0O&1',
  textSize: '48px',
  baseFonts: ['monospace', 'sans-serif', 'serif'],
} as const);

/**
 * Font preference presets (FingerprintJS `font_preferences.ts`, FP Pro `fontPreferences`). Measured
 * in our isolated area without FingerprintJS's iframe zoom compensation, so values match it only at
 * zoom 100 % and devicePixelRatio 1.
 */
export const PREFERENCE_TEXT = 'mmMwWLliI0fiflO&1';
export const PREFERENCE_PRESETS: Readonly<Record<string, string>> = Object.freeze({
  default: '',
  apple: 'font: -apple-system-body',
  serif: 'font-family: serif',
  sans: 'font-family: sans-serif',
  mono: 'font-family: monospace',
  min: 'font-size: 1px',
  system: 'font-family: system-ui',
});

/** Raw value of render.fonts (catalog R4). Detection is derived on the server from the sizes. */
export interface FontsRaw {
  readonly testString: string;
  readonly textSize: string;
  readonly baseFonts: readonly string[];
  /** `[width, height]` (offsetWidth/offsetHeight) of the test string per base family. */
  readonly base: ReadonlyArray<readonly [number, number]>;
  /** Probed families in order. */
  readonly families: readonly string[];
  /** Candidates not requested in this engine (see `GECKO_HIDDEN_FONTS`). */
  readonly skippedFamilies: readonly string[];
  /** Per family: `[wMono, hMono, wSans, hSans, wSerif, hSerif]` with the family first in the stack. */
  readonly sizes: ReadonlyArray<readonly number[]>;
  /** `getBoundingClientRect().width` per preference preset. */
  readonly preferences: Readonly<Record<string, number | null>>;
}

const quoted = (family: string) => `'${family.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Families measured per layout pass. */
export const FONT_CHUNK = 8;

/**
 * Families that Firefox hides at its standard font-visibility level ("blocked at visibility level
 * 3 (requires 4)"). Requesting one logs a console warning, and the measurement would equal the
 * fallback anyway, so Gecko skips them (plan §7.5). Under ETP Strict or private browsing Firefox
 * lowers the level and warns for every blocked installed font: inherent to any font probe.
 */
export const GECKO_HIDDEN_FONTS: readonly string[] = ['Gill Sans'];

export const fontsCollector: Collector<FontsRaw> = {
  id: 'render.fonts',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  timeoutMs: 8000,
  supports: (env) => hasDocument(env.global),
  async collect({ env, signal }) {
    const area = createMeasuringArea(env.global);
    if (!area) throw new Error('document is not available');
    try {
      const doc = area.document;
      const holder = doc.createElement('div');
      holder.style.cssText = `position: relative; font-size: ${FONT_PROBE.textSize}`;
      area.root.appendChild(holder);
      const span = (fontFamily: string) => {
        const element = doc.createElement('span');
        element.style.cssText = 'position: absolute; top: 0; left: 0; white-space: nowrap';
        element.style.fontFamily = fontFamily;
        element.textContent = FONT_PROBE.testString;
        holder.appendChild(element);
        return element;
      };
      const baseSpans = FONT_PROBE.baseFonts.map((base) => span(base));

      const preferenceHost = doc.createElement('div');
      preferenceHost.style.cssText = 'position: relative; width: 4000px';
      area.root.appendChild(preferenceHost);
      const presetSpans = Object.entries(PREFERENCE_PRESETS).map(([name, css]) => {
        const element = doc.createElement('span');
        element.style.cssText = `white-space: nowrap; ${css}`;
        element.textContent = PREFERENCE_TEXT;
        preferenceHost.append(doc.createElement('br'), element);
        return [name, element] as const;
      });

      const base = baseSpans.map((element) => [element.offsetWidth, element.offsetHeight] as const);
      const preferences = Object.fromEntries(
        presetSpans.map(([name, element]) => [
          name,
          finiteOrNull(element.getBoundingClientRect().width),
        ]),
      );

      // Font lookups are slow in some engines (3–4 s for the whole list on a cold Firefox start
      // run), so families are measured in chunks with a yield in between: one layout pass per
      // chunk and no long task. Every span is positioned at the origin, so chunking cannot change
      // any measurement.
      const hidden = isGecko(env.global) ? GECKO_HIDDEN_FONTS : [];
      const candidates = candidateFonts();
      const families = candidates.filter((family) => !hidden.includes(family));
      const skippedFamilies = candidates.filter((family) => hidden.includes(family));
      const sizes: number[][] = [];
      for (let start = 0; start < families.length; start += FONT_CHUNK) {
        await yieldToPage();
        if (signal.aborted) throw new Error('render.fonts was aborted');
        const chunk = families
          .slice(start, start + FONT_CHUNK)
          .map((family) => FONT_PROBE.baseFonts.map((b) => span(`${quoted(family)}, ${b}`)));
        for (const spans of chunk) {
          sizes.push(spans.flatMap((element) => [element.offsetWidth, element.offsetHeight]));
          for (const element of spans) element.remove();
        }
      }
      return {
        testString: FONT_PROBE.testString,
        textSize: FONT_PROBE.textSize,
        baseFonts: FONT_PROBE.baseFonts,
        base,
        families,
        skippedFamilies,
        sizes,
        preferences,
      };
    } finally {
      area.remove();
    }
  },
};
