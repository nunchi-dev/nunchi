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

/** Unstyled form controls whose default geometry follows the OS theme and UI language. */
const CONTROLS: ReadonlyArray<readonly [string, string, Record<string, string>]> = [
  ['button', 'button', {}],
  ['input-text', 'input', { type: 'text' }],
  ['input-checkbox', 'input', { type: 'checkbox' }],
  ['input-radio', 'input', { type: 'radio' }],
  ['input-range', 'input', { type: 'range' }],
  ['input-file', 'input', { type: 'file' }],
  ['input-date', 'input', { type: 'date' }],
  ['input-color', 'input', { type: 'color' }],
  ['select', 'select', {}],
  ['textarea', 'textarea', {}],
  ['progress', 'progress', {}],
  ['meter', 'meter', {}],
];

/** The sizes are null when skipped. */
export interface ControlGeometry {
  readonly control: string;
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * Raw default styles and form-control geometry (registry: css.layout-defaults, catalog C4). The
 * probes are unstyled elements in a shadow root that page styles do not reach. Zoom or a transform
 * on the page's root element still scales the geometry, which `probeBox` shows; so does an
 * embedding page's zoom when the SDK runs in a frame, which only `framed` shows. In Firefox and
 * WebKit root zoom changes the default font sizes too (16.0025px for 16px), so every field, not
 * only the geometry, is gated on both.
 */
export interface LayoutDefaultsRaw {
  /** Computed `font-size` and `font-family` of a fresh element: browser defaults and zoom. */
  readonly defaultFontSize: string | null;
  readonly defaultFontFamily: string | null;
  /** Computed `font-size` of a span with `font-family: monospace`. */
  readonly defaultMonospaceFontSize: string | null;
  /** Height of one line with `line-height: normal` (fractional CSS px); null when skipped. */
  readonly normalLineHeight: number | null;
  /**
   * Number of standard properties in a computed style declaration. Custom properties (`--*`) are
   * not counted: the page declares them or registers them with @property, and they reach every
   * element whatever resets the probe host applies.
   */
  readonly computedStyleLength: number | null;
  readonly controls: ControlGeometry[];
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

/** The engine's own properties in a computed style: every name that is not a custom property. */
function standardPropertyCount(style: CSSStyleDeclaration): number {
  let count = 0;
  for (let i = 0; i < style.length; i++) {
    if (!style.item(i).startsWith('--')) count += 1;
  }
  return count;
}

export const layoutDefaultsCollector: Collector<LayoutDefaultsRaw> = {
  id: 'css.layout-defaults',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  params: { controls: CONTROLS.map(([name]) => name), probeLang: PROBE_LANG },
  supports: (env) => shadowProbeSupported(env.global),
  async collect({ env }) {
    const document = documentOf(env.global) as Document;
    const getComputedStyle = readProp(env.global, 'getComputedStyle') as (
      e: Element,
    ) => CSSStyleDeclaration;
    const computed = (element: Element) =>
      attempt(() => getComputedStyle.call(env.global, element));
    const pageFonts = readPageFonts(document);
    const framed = isFramed(env.global);
    return withShadowProbe(document, (root) => {
      const probeBox = measureProbeBox(document, root);
      const devicePixelRatio = readPixelRatio(env.global);
      const plain = document.createElement('div');
      root.appendChild(plain);
      // Fonts are read, and probes of a page font left out, before anything that uses the font.
      const style = computed(plain);
      const defaultFamily = style.ok ? style.value.fontFamily : null;
      const parent = probeParent(document, root, pageFonts, defaultFamily);
      // A neutral span, not <code>: no style sheet targets it, so the monospace family alone
      // decides its size.
      const mono = document.createElement('span');
      mono.style.fontFamily = 'monospace';
      parent.appendChild(mono);
      const monoStyle = computed(mono);
      let lineHeight: number | null = null;
      if (!pageFonts.blocks(defaultFamily)) {
        const line = document.createElement('div');
        line.textContent = 'Ag';
        line.style.lineHeight = 'normal';
        parent.appendChild(line);
        const rect = attempt(() => line.getBoundingClientRect());
        if (rect.ok) lineHeight = rect.value.height;
      }
      let buttonFamily: string | null = null;
      const controls = CONTROLS.map(([control, tag, attributes]): ControlGeometry => {
        const element = document.createElement(tag);
        for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
        element.style.display = 'none';
        parent.appendChild(element);
        const own = computed(element);
        const family = own.ok ? own.value.fontFamily : null;
        if (control === 'button') buttonFamily = family;
        // Firefox puts a button in the date input.
        if (pageFonts.blocks(control === 'input-date' ? `${family}, ${buttonFamily}` : family)) {
          element.remove();
          return { control, width: null, height: null };
        }
        element.style.display = '';
        const rect = attempt(() => element.getBoundingClientRect());
        return rect.ok
          ? { control, width: rect.value.width, height: rect.value.height }
          : { control, width: null, height: null };
      });
      return {
        defaultFontSize: style.ok ? style.value.fontSize : null,
        defaultFontFamily: defaultFamily,
        defaultMonospaceFontSize: monoStyle.ok ? monoStyle.value.fontSize : null,
        normalLineHeight: lineHeight,
        computedStyleLength: style.ok ? standardPropertyCount(style.value) : null,
        controls,
        probeBox,
        devicePixelRatio,
        framed,
        skippedFonts: pageFonts.skipped(),
      };
    });
  },
};
