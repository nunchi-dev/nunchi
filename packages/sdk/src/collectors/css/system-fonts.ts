import { attempt, documentOf } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';
import {
  measureProbeScale,
  PROBE_LANG,
  type ProbeScale,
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

const TEXT = 'mmmmmmmmmmlli 가나다 0123';
const SIZE = '32px';

export interface FontKeywordStyle {
  readonly keyword: string;
  readonly family: string | null;
  readonly size: string | null;
  readonly weight: string | null;
  readonly style: string | null;
  /** Rendered size of params.text in this font (fractional CSS px). */
  readonly width: number | null;
  readonly height: number | null;
}

export interface FontFamilySize {
  readonly family: string;
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * Raw system font keywords and generic families (registry: css.system-fonts, catalog C3). The
 * probe spans sit in a shadow root that page styles do not reach: every property they do not set
 * has its initial value. Zoom or a transform on the page's root element still scales the rendered
 * sizes; `probeScale` says by how much.
 */
export interface SystemFontsRaw {
  readonly keywords: FontKeywordStyle[];
  readonly families: FontFamilySize[];
  /** Scale of the probes: widths and heights are comparable only where both ratios are 1. */
  readonly probeScale: ProbeScale | null;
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
    const size = (element: Element) => {
      const rect = attempt(() => element.getBoundingClientRect());
      return rect.ok
        ? { width: rect.value.width, height: rect.value.height }
        : { width: null, height: null };
    };
    return withShadowProbe(document, (root) => {
      const probeScale = measureProbeScale(document, root);
      const span = () => {
        const element = document.createElement('span');
        element.textContent = TEXT;
        element.style.whiteSpace = 'nowrap';
        root.appendChild(element);
        return element;
      };
      const keywords = KEYWORDS.map((keyword): FontKeywordStyle => {
        const element = span();
        element.style.font = keyword;
        const style = attempt(() => getComputedStyle.call(env.global, element));
        const read = (property: string) =>
          style.ok ? style.value.getPropertyValue(property) || null : null;
        return {
          keyword,
          family: read('font-family'),
          size: read('font-size'),
          weight: read('font-weight'),
          style: read('font-style'),
          ...size(element),
        };
      });
      const families = FAMILIES.map((family): FontFamilySize => {
        const element = span();
        element.style.fontSize = SIZE;
        element.style.fontFamily = family;
        return { family, ...size(element) };
      });
      return { keywords, families, probeScale };
    });
  },
};
