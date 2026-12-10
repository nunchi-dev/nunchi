import { attempt, documentOf } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';
import { shadowProbeSupported, withShadowProbe } from './shadow-probe.js';

/** CSS system colour keywords (CSS Color 4) followed by the deprecated ones: 42 in total. */
const KEYWORDS = [
  'AccentColor',
  'AccentColorText',
  'ActiveText',
  'ButtonBorder',
  'ButtonFace',
  'ButtonText',
  'Canvas',
  'CanvasText',
  'Field',
  'FieldText',
  'GrayText',
  'Highlight',
  'HighlightText',
  'LinkText',
  'Mark',
  'MarkText',
  'SelectedItem',
  'SelectedItemText',
  'VisitedText',
  'ActiveBorder',
  'ActiveCaption',
  'AppWorkspace',
  'Background',
  'ButtonHighlight',
  'ButtonShadow',
  'CaptionText',
  'InactiveBorder',
  'InactiveCaption',
  'InactiveCaptionText',
  'InfoBackground',
  'InfoText',
  'Menu',
  'MenuText',
  'Scrollbar',
  'ThreeDDarkShadow',
  'ThreeDFace',
  'ThreeDHighlight',
  'ThreeDLightShadow',
  'ThreeDShadow',
  'Window',
  'WindowFrame',
  'WindowText',
] as const;

const SCHEMES = ['light', 'dark'] as const;

/**
 * Raw computed system colours (registry: css.system-colors, catalog C2). Per colour scheme, each
 * keyword maps to its computed `color`, or `null` when `CSS.supports` rejects the keyword. The
 * probe sits in a shadow root, so no page rule (`* { color: red !important }`) overrides it.
 */
export interface SystemColorsRaw {
  readonly light: Record<string, string | null>;
  readonly dark: Record<string, string | null>;
}

export const systemColorsCollector: Collector<SystemColorsRaw> = {
  id: 'css.system-colors',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 500,
  phase: 't0',
  params: { keywords: [...KEYWORDS], colorSchemes: [...SCHEMES] },
  supports: (env) => shadowProbeSupported(env.global),
  async collect({ env }) {
    const document = documentOf(env.global) as Document;
    const getComputedStyle = readProp(env.global, 'getComputedStyle') as (
      e: Element,
    ) => CSSStyleDeclaration;
    const css = readProp(env.global, 'CSS');
    const supports = readProp(css, 'supports') as ((p: string, v: string) => boolean) | undefined;
    return withShadowProbe(document, (root) => {
      const out = { light: {}, dark: {} } as Record<
        (typeof SCHEMES)[number],
        Record<string, string | null>
      >;
      for (const scheme of SCHEMES) {
        const probe = document.createElement('span');
        probe.style.colorScheme = scheme;
        // Not rendered, so that a page font named like the default font is not downloaded for it.
        probe.style.display = 'none';
        root.appendChild(probe);
        for (const keyword of KEYWORDS) {
          const supported = attempt(() => supports?.call(css, 'color', keyword) ?? true);
          if (supported.ok && !supported.value) {
            out[scheme][keyword] = null;
            continue;
          }
          probe.style.color = keyword;
          const color = attempt(() => getComputedStyle.call(env.global, probe).color);
          out[scheme][keyword] = color.ok ? color.value : null;
        }
      }
      return out;
    });
  },
};
