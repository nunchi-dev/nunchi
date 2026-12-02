import { attempt } from '../../core/probe.js';
import { asString, readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/** Media features and the values probed for each (registry params). */
const FEATURES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['prefers-color-scheme', ['light', 'dark']],
  ['prefers-reduced-motion', ['no-preference', 'reduce']],
  ['prefers-contrast', ['no-preference', 'more', 'less', 'custom']],
  ['prefers-reduced-transparency', ['no-preference', 'reduce']],
  ['prefers-reduced-data', ['no-preference', 'reduce']],
  ['forced-colors', ['none', 'active']],
  ['inverted-colors', ['none', 'inverted']],
  ['color-gamut', ['srgb', 'p3', 'rec2020']],
  ['dynamic-range', ['standard', 'high']],
  ['video-dynamic-range', ['standard', 'high']],
  ['pointer', ['none', 'coarse', 'fine']],
  ['any-pointer', ['none', 'coarse', 'fine']],
  ['hover', ['none', 'hover']],
  ['any-hover', ['none', 'hover']],
  ['update', ['none', 'slow', 'fast']],
  ['overflow-block', ['none', 'scroll', 'paged']],
  ['overflow-inline', ['none', 'scroll']],
  ['scripting', ['none', 'initial-only', 'enabled']],
  [
    'display-mode',
    [
      'browser',
      'fullscreen',
      'standalone',
      'minimal-ui',
      'picture-in-picture',
      'window-controls-overlay',
    ],
  ],
  ['device-posture', ['continuous', 'folded']],
  ['orientation', ['portrait', 'landscape']],
  ['grid', ['0', '1']],
];

const QUERIES: readonly string[] = FEATURES.flatMap(([feature, values]) =>
  values.map((value) => `(${feature}: ${value})`),
);

/** Raw media query evaluation (registry: css.media-queries, catalog C1). */
export interface MediaQueriesRaw {
  /** Queries from params.queries that matched. */
  readonly matched: string[];
  /** Queries the engine did not understand (`media` serialises to "not all"). */
  readonly unparsed: string[];
  /** Bits per colour component: the largest n with `(min-color: n)`. */
  readonly colorBits: number | null;
  readonly monochromeBits: number | null;
  /** The largest x (0.01 dppx steps, binary search) with `(min-resolution: xdppx)`. */
  readonly resolutionDppx: number | null;
}

type MatchMedia = (query: string) => MediaQueryList;

function largest(matches: (n: number) => boolean, low: number, high: number): number | null {
  if (!matches(low)) return null;
  let lo = low;
  let hi = high;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (matches(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export const mediaQueriesCollector: Collector<MediaQueriesRaw> = {
  id: 'css.media-queries',
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 500,
  phase: 't0',
  params: { queries: QUERIES, colorBitsRange: [0, 16], resolutionRange: [0.25, 8] },
  supports: (env) => typeof readProp(env.global, 'matchMedia') === 'function',
  async collect({ env }) {
    const matchMedia = readProp(env.global, 'matchMedia') as MatchMedia;
    const evaluate = (query: string): MediaQueryList | null => {
      const result = attempt(() => matchMedia.call(env.global, query));
      return result.ok ? result.value : null;
    };
    const matched: string[] = [];
    const unparsed: string[] = [];
    for (const query of QUERIES) {
      const list = evaluate(query);
      if (!list) continue;
      if (asString(list.media) === 'not all') unparsed.push(query);
      else if (list.matches) matched.push(query);
    }
    const matches = (query: string) => evaluate(query)?.matches === true;
    const resolution = largest((n) => matches(`(min-resolution: ${n / 100}dppx)`), 25, 800);
    return {
      matched,
      unparsed,
      colorBits: largest((n) => matches(`(min-color: ${n})`), 0, 16),
      monochromeBits: largest((n) => matches(`(min-monochrome: ${n})`), 0, 16),
      resolutionDppx: resolution === null ? null : resolution / 100,
    };
  },
};
