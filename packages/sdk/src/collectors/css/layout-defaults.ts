import { attempt, documentOf, removeQuietly } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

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

/** Raw default styles and form-control geometry (registry: css.layout-defaults, catalog C4). */
export interface LayoutDefaultsRaw {
  /** Computed `font-size` and `font-family` of a fresh element: browser defaults and zoom. */
  readonly defaultFontSize: string | null;
  readonly defaultFontFamily: string | null;
  readonly defaultMonospaceFontSize: string | null;
  /** Height of one line with `line-height: normal` (fractional CSS px). */
  readonly normalLineHeight: number | null;
  /** Number of properties in a computed style declaration. */
  readonly computedStyleLength: number | null;
  readonly controls: ControlGeometry[];
}

export const layoutDefaultsCollector: Collector<LayoutDefaultsRaw> = {
  id: 'css.layout-defaults',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  params: { controls: CONTROLS.map(([name]) => name) },
  supports: (env) => documentOf(env.global) !== null,
  async collect({ env }) {
    const document = documentOf(env.global) as Document;
    const getComputedStyle = readProp(env.global, 'getComputedStyle') as (
      e: Element,
    ) => CSSStyleDeclaration;
    // The probe still sits in the page; `all: initial` drops inherited page styles.
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'all:initial;position:absolute;left:-10000px;top:0;visibility:hidden;pointer-events:none';
    (document.body ?? document.documentElement).appendChild(host);
    try {
      const plain = document.createElement('div');
      host.appendChild(plain);
      const mono = document.createElement('code');
      mono.style.fontFamily = 'monospace';
      host.appendChild(mono);
      const line = document.createElement('div');
      line.textContent = 'Ag';
      line.style.lineHeight = 'normal';
      host.appendChild(line);
      const style = attempt(() => getComputedStyle.call(env.global, plain));
      const monoStyle = attempt(() => getComputedStyle.call(env.global, mono));
      const lineRect = attempt(() => line.getBoundingClientRect());
      const controls = CONTROLS.map(([control, tag, attributes]): ControlGeometry => {
        const element = document.createElement(tag);
        for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
        host.appendChild(element);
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
        computedStyleLength: style.ok ? style.value.length : null,
        controls,
      };
    } finally {
      removeQuietly(host);
    }
  },
};
