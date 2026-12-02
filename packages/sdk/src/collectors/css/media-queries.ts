import { attempt } from '../../core/probe.js';
import { asString, readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

type Features = ReadonlyArray<readonly [string, readonly string[]]>;

/**
 * The media features FingerprintJS and ThumbmarkJS read, in the order of W9's reference collector
 * (W9 contract §2). The adapters look the queries up by their exact text.
 */
const ADAPTER_FEATURES: Features = [
  ['color-gamut', ['rec2020', 'p3', 'srgb']],
  ['prefers-contrast', ['no-preference', 'high', 'more', 'low', 'less', 'forced']],
  ['forced-colors', ['active', 'none']],
  ['inverted-colors', ['inverted', 'none']],
  ['prefers-reduced-motion', ['reduce', 'no-preference']],
  ['prefers-reduced-transparency', ['reduce', 'no-preference']],
  ['dynamic-range', ['high', 'standard']],
  ['video-dynamic-range', ['standard', 'high']],
  ['prefers-color-scheme', ['light', 'dark']],
  ['any-hover', ['hover', 'none']],
  ['any-pointer', ['none', 'coarse', 'fine']],
  ['pointer', ['none', 'coarse', 'fine']],
  ['hover', ['hover', 'none']],
  ['update', ['fast', 'slow']],
  ['scripting', ['none', 'initial-only', 'enabled']],
];

/** FingerprintJS's monochrome gate: the depth is only searched when this matches. */
const MONOCHROME_QUERY = '(min-monochrome: 0)';

/** Further features for the measurement-set models. */
const EXTRA_FEATURES: Features = [
  ['prefers-contrast', ['custom']],
  ['prefers-reduced-data', ['no-preference', 'reduce']],
  ['update', ['none']],
  ['overflow-block', ['none', 'scroll', 'paged']],
  ['overflow-inline', ['none', 'scroll']],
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

const queriesOf = (features: Features): string[] =>
  features.flatMap(([feature, values]) => values.map((value) => `(${feature}: ${value})`));

/** Every query, in order: `params.queries` of the registry entry. */
export const MEDIA_QUERIES: readonly string[] = [
  ...queriesOf(ADAPTER_FEATURES),
  MONOCHROME_QUERY,
  ...queriesOf(EXTRA_FEATURES),
];

/** Raw media query evaluation (registry: css.media-queries, catalog C1). */
export interface MediaQueriesRaw {
  /** Query from params.queries → `matchMedia(query).matches`; `null` when the call threw. */
  readonly matches: Record<string, boolean | null>;
  /** Queries the engine did not understand (`media` serialises to "not all"). */
  readonly unparsed: string[];
  /** Bits per colour component: the largest n with `(min-color: n)`. */
  readonly colorBits: number | null;
  /**
   * FingerprintJS `getMonochromeDepth`: `null` when `(min-monochrome: 0)` does not match,
   * otherwise the smallest i in 0..100 with `(max-monochrome: i)`, or 101 when none matches.
   */
  readonly monochrome: number | null;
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
  params: { queries: MEDIA_QUERIES, colorBitsRange: [0, 16], resolutionRange: [0.25, 8] },
  supports: (env) => typeof readProp(env.global, 'matchMedia') === 'function',
  async collect({ env }) {
    const matchMedia = readProp(env.global, 'matchMedia') as MatchMedia;
    const evaluate = (query: string): MediaQueryList | null => {
      const result = attempt(() => matchMedia.call(env.global, query));
      return result.ok ? result.value : null;
    };
    const matches: Record<string, boolean | null> = {};
    const unparsed: string[] = [];
    for (const query of MEDIA_QUERIES) {
      const list = evaluate(query);
      if (!list) {
        matches[query] = null;
        continue;
      }
      matches[query] = list.matches === true;
      if (asString(list.media) === 'not all') unparsed.push(query);
    }
    const test = (query: string) => evaluate(query)?.matches === true;
    let monochrome: number | null = null;
    if (matches[MONOCHROME_QUERY]) {
      monochrome = 101;
      for (let i = 0; i <= 100; i++) {
        if (test(`(max-monochrome: ${i})`)) {
          monochrome = i;
          break;
        }
      }
    }
    const resolution = largest((n) => test(`(min-resolution: ${n / 100}dppx)`), 25, 800);
    return {
      matches,
      unparsed,
      colorBits: largest((n) => test(`(min-color: ${n})`), 0, 16),
      monochrome,
      resolutionDppx: resolution === null ? null : resolution / 100,
    };
  },
};
