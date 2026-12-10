import { attempt } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/** `CSS.supports(condition)` probes; recent features date the engine version. */
const CONDITIONS = [
  'container-type: inline-size',
  'selector(:has(a))',
  'anchor-name: --a',
  'position-try-fallbacks: flip-block',
  'at-rule(@scope)',
  'at-rule(@starting-style)',
  'view-transition-name: a',
  'view-transition-class: a',
  'text-wrap: balance',
  'text-wrap: pretty',
  'color: color-mix(in srgb, red, blue)',
  'color: rgb(from red r g b)',
  'color: light-dark(red, blue)',
  'color: oklch(0.5 0.1 120)',
  'color: color(display-p3 1 0 0)',
  'width: calc(1px * sin(1rad))',
  'width: round(1.5px, 1px)',
  'width: calc-size(auto, size)',
  'width: anchor-size(width)',
  'width: stretch',
  'width: -webkit-fill-available',
  'width: -moz-available',
  'grid-template-columns: subgrid',
  'grid-template-rows: masonry',
  'display: grid-lanes',
  'selector(&)',
  'selector(:user-invalid)',
  'selector(:popover-open)',
  'selector(:modal)',
  'selector(:state(x))',
  'selector(::target-text)',
  'selector(::highlight(x))',
  'selector(::details-content)',
  'selector(::scroll-marker)',
  'selector(::picker(select))',
  'selector(:open)',
  'field-sizing: content',
  'interpolate-size: allow-keywords',
  'animation-timeline: scroll()',
  'animation-trigger: none',
  'text-box: trim-both cap alphabetic',
  'reading-flow: grid-rows',
  'appearance: base-select',
  'corner-shape: squircle',
  'dynamic-range-limit: standard',
  'transition-behavior: allow-discrete',
  'overlay: auto',
  'font-variant-emoji: emoji',
  'text-autospace: normal',
  'text-spacing-trim: normal',
  'hanging-punctuation: first',
  'initial-letter: 2',
  'math-depth: 1',
  'font-size-adjust: from-font',
  'ruby-align: center',
  'white-space-collapse: collapse',
  'scrollbar-color: red blue',
  'scrollbar-gutter: stable',
  'content-visibility: auto',
  'contain-intrinsic-size: auto 1px',
  'overflow: clip',
  'backdrop-filter: blur(1px)',
  '-webkit-backdrop-filter: blur(1px)',
  '-webkit-text-stroke: 1px',
  'print-color-adjust: exact',
  'zoom: 1',
  'offset-path: path("M0 0")',
  'display: ruby',
  'display: math',
  'accent-color: red',
  'aspect-ratio: 1',
  'inset: 0',
  'translate: 1px',
  'paint-order: stroke',
  'text-decoration-skip-ink: auto',
  'text-underline-offset: 1px',
  'font-palette: dark',
  'image-rendering: crisp-edges',
  'image-rendering: pixelated',
  'user-select: none',
  '-webkit-user-select: none',
] as const;

/** Raw `CSS.supports` results (registry: css.supports, catalog C5). */
export interface SupportsRaw {
  /** Conditions from params.conditions that the engine supports. */
  readonly supported: string[];
}

export const supportsCollector: Collector<SupportsRaw> = {
  id: 'css.supports',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 500,
  phase: 't0',
  params: { conditions: [...CONDITIONS] },
  supports: (env) => typeof readProp(readProp(env.global, 'CSS'), 'supports') === 'function',
  async collect({ env }) {
    const css = readProp(env.global, 'CSS');
    const supports = readProp(css, 'supports') as (condition: string) => boolean;
    const supported = CONDITIONS.filter((condition) => {
      const result = attempt(() => supports.call(css, condition));
      return result.ok && result.value === true;
    });
    return { supported };
  },
};
