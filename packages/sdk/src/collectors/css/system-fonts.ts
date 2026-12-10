import { attempt, documentOf } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';
import { probeParent, readPageFonts } from './page-fonts.js';
import {
  isFramed,
  measureProbeBox,
  PROBE_LANG,
  type ProbeBox,
  readPixelRatio,
  shadowProbeSupported,
  withShadowProbe,
} from './shadow-probe.js';

/** `font:` system keywords: the computed values reveal the OS UI fonts. */
const KEYWORDS = ['caption', 'icon', 'menu', 'message-box', 'small-caption', 'status-bar'] as const;

/** Generic and system families: their rendered width reveals the font each resolves to. */
const FAMILIES = [
  'system-ui',
  '-apple-system',
  'BlinkMacSystemFont',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'math',
  'emoji',
  'fangsong',
] as const;

/**
 * Latin only. With Hangul, the first reading of a Firefox just launched on Linux was that of
 * another fallback font than the later ones (review finding sdk-env-css-r6-2).
 */
const TEXT = 'mmmmmmmmmmlli 0123';
const SIZE = '32px';

export interface FontKeywordStyle {
  readonly keyword: string;
  readonly family: string | null;
  readonly size: string | null;
  readonly weight: string | null;
  readonly style: string | null;
  /** Rendered size of params.text in this font (fractional CSS px); null when skipped. */
  readonly width: number | null;
  readonly height: number | null;
}

/** The sizes are null when skipped. */
export interface FontFamilySize {
  readonly family: string;
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * Raw system font keywords and generic families (registry: css.system-fonts, catalog C3). The
 * probe spans sit in a shadow root that page styles do not reach: every property they do not set
 * has its initial value. Zoom or a transform on the page's root element still scales the rendered
 * sizes, which `probeBox` shows; so does an embedding page's zoom when the SDK runs in a frame,
 * which only `framed` shows. In Firefox and WebKit root zoom changes the computed font sizes too
 * (11.999999px for 12px), so every field, not only the sizes, is gated on both.
 */
export interface SystemFontsRaw {
  readonly keywords: FontKeywordStyle[];
  readonly families: FontFamilySize[];
  /** The reference box: every field is comparable only where it is unscaled (see ProbeBox). */
  readonly probeBox: ProbeBox | null;
  /** The window's devicePixelRatio when the probes were measured, which the gate needs. */
  readonly devicePixelRatio: number | null;
  /** The SDK's window is a frame: every field is comparable only where this is false. */
  readonly framed: boolean;
  /**
   * Fonts of the probes that the page declares a face for: the probes that use them are not
   * measured. `null` when the page's fonts cannot be read, so a size may be one of a page font.
   */
  readonly skippedFonts: string[] | null;
}

export const systemFontsCollector: Collector<SystemFontsRaw> = {
  id: 'css.system-fonts',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  params: {
    keywords: [...KEYWORDS],
    families: [...FAMILIES],
    text: TEXT,
    size: SIZE,
    probeLang: PROBE_LANG,
  },
  supports: (env) => shadowProbeSupported(env.global),
  async collect({ env }) {
    const document = documentOf(env.global) as Document;
    const getComputedStyle = readProp(env.global, 'getComputedStyle') as (
      e: Element,
    ) => CSSStyleDeclaration;
    const unmeasured = { width: null, height: null };
    const size = (element: Element) => {
      const rect = attempt(() => element.getBoundingClientRect());
      return rect.ok ? { width: rect.value.width, height: rect.value.height } : unmeasured;
    };
    const computed = (element: Element) =>
      attempt(() => getComputedStyle.call(env.global, element));
    const pageFonts = readPageFonts(document);
    const framed = isFramed(env.global);
    return withShadowProbe(document, (root) => {
      const probeBox = measureProbeBox(document, root);
      const devicePixelRatio = readPixelRatio(env.global);
      const plain = document.createElement('div');
      root.appendChild(plain);
      const plainStyle = computed(plain);
      const defaultFamily = plainStyle.ok ? plainStyle.value.fontFamily : null;
      const parent = probeParent(document, root, pageFonts, defaultFamily);
      const span = () => {
        const element = document.createElement('span');
        element.textContent = TEXT;
        element.style.whiteSpace = 'nowrap';
        // Fonts are read, and probes of a page font removed, before anything that uses the font.
        element.style.display = 'none';
        parent.appendChild(element);
        return element;
      };
      const measure = (element: HTMLElement, fontFamily: string | null) => {
        if (pageFonts.blocks(fontFamily)) {
          element.remove();
          return unmeasured;
        }
        element.style.display = '';
        return size(element);
      };
      // Where WebKit lacks a family, its standard font stands in, also when it is a page font.
      const fallback = defaultFamily === '-webkit-standard' ? `, ${defaultFamily}` : '';
      const keywords = KEYWORDS.map((keyword): FontKeywordStyle => {
        const element = span();
        element.style.font = keyword;
        const style = computed(element);
        const read = (property: string) =>
          style.ok ? style.value.getPropertyValue(property) || null : null;
        const family = read('font-family');
        return {
          keyword,
          family,
          size: read('font-size'),
          weight: read('font-weight'),
          style: read('font-style'),
          ...measure(element, family),
        };
      });
      const families = FAMILIES.map((family): FontFamilySize => {
        const element = span();
        element.style.fontSize = SIZE;
        element.style.fontFamily = family;
        return { family, ...measure(element, family + fallback) };
      });
      return {
        keywords,
        families,
        probeBox,
        devicePixelRatio,
        framed,
        skippedFonts: pageFonts.skipped(),
      };
    });
  },
};
