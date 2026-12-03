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

export interface ControlGeometry {
  readonly control: string;
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * Raw default styles and form-control geometry (registry: css.layout-defaults, catalog C4). The
 * probes are unstyled elements in a shadow root that page styles do not reach. Zoom or a transform
 * on the page's root element still scales the geometry; `probeScale` says by how much.
 */
export interface LayoutDefaultsRaw {
  /** Computed `font-size` and `font-family` of a fresh element: browser defaults and zoom. */
  readonly defaultFontSize: string | null;
  readonly defaultFontFamily: string | null;
  /** Computed `font-size` of a span with `font-family: monospace`. */
  readonly defaultMonospaceFontSize: string | null;
  /** Height of one line with `line-height: normal` (fractional CSS px). */
  readonly normalLineHeight: number | null;
  /**
   * Number of standard properties in a computed style declaration. Custom properties (`--*`) are
   * not counted: the page declares them or registers them with @property, and they reach every
   * element whatever resets the probe host applies.
   */
  readonly computedStyleLength: number | null;
  readonly controls: ControlGeometry[];
  /** Scale of the probes: geometry is comparable only where both ratios are 1. */
  readonly probeScale: ProbeScale | null;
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
    return withShadowProbe(document, (root) => {
      const probeScale = measureProbeScale(document, root);
      const plain = document.createElement('div');
      root.appendChild(plain);
      // A neutral span, not <code>: no style sheet targets it, so the monospace family alone
      // decides its size.
      const mono = document.createElement('span');
      mono.style.fontFamily = 'monospace';
      root.appendChild(mono);
      const line = document.createElement('div');
      line.textContent = 'Ag';
      line.style.lineHeight = 'normal';
      root.appendChild(line);
      const style = attempt(() => getComputedStyle.call(env.global, plain));
      const monoStyle = attempt(() => getComputedStyle.call(env.global, mono));
      const lineRect = attempt(() => line.getBoundingClientRect());
      const controls = CONTROLS.map(([control, tag, attributes]): ControlGeometry => {
        const element = document.createElement(tag);
        for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
        root.appendChild(element);
        const rect = attempt(() => element.getBoundingClientRect());
        return rect.ok
          ? { control, width: rect.value.width, height: rect.value.height }
          : { control, width: null, height: null };
      });
      return {
        defaultFontSize: style.ok ? style.value.fontSize : null,
        defaultFontFamily: style.ok ? style.value.fontFamily : null,
        defaultMonospaceFontSize: monoStyle.ok ? monoStyle.value.fontSize : null,
        normalLineHeight: lineRect.ok ? lineRect.value.height : null,
        computedStyleLength: style.ok ? standardPropertyCount(style.value) : null,
        controls,
        probeScale,
      };
    });
  },
};
