import { describe, expect, it } from 'vitest';
import { layoutDefaultsCollector } from '../../../src/collectors/css/layout-defaults.js';
import { MEDIA_QUERIES, mediaQueriesCollector } from '../../../src/collectors/css/media-queries.js';
import { supportsCollector } from '../../../src/collectors/css/supports.js';
import { systemColorsCollector } from '../../../src/collectors/css/system-colors.js';
import { systemFontsCollector } from '../../../src/collectors/css/system-fonts.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

/** matchMedia over a fixed environment: unknown features serialise to "not all". */
function matchMedia(env: Record<string, string | number>) {
  return (query: string) => {
    const match = /^\((min-|max-)?([a-z-]+): ([^)]+)\)$/.exec(query);
    if (!match) return { media: 'not all', matches: false };
    const [, prefix, feature, value] = match as unknown as [
      string,
      string | undefined,
      string,
      string,
    ];
    if (!(feature in env)) return { media: 'not all', matches: false };
    const actual = env[feature];
    let matches = String(actual) === value;
    if (prefix === 'min-') matches = Number(actual) >= Number.parseFloat(value);
    if (prefix === 'max-') matches = Number(actual) <= Number.parseFloat(value);
    return { media: query, matches };
  };
}

describe('css.media-queries', () => {
  it('maps every query of params.queries to matches, adapter queries first', async () => {
    const raw = await mediaQueriesCollector.collect(
      fakeContext({
        matchMedia: matchMedia({
          'prefers-color-scheme': 'dark',
          pointer: 'fine',
          'any-pointer': 'fine',
          color: 8,
          resolution: 1.25,
        }),
      }),
    );
    const queries = mediaQueriesCollector.params?.queries as string[];
    expect(queries).toBe(MEDIA_QUERIES);
    expect(new Set(queries).size).toBe(queries.length);
    expect(queries.slice(0, 3)).toEqual([
      '(color-gamut: rec2020)',
      '(color-gamut: p3)',
      '(color-gamut: srgb)',
    ]);
    expect(queries.indexOf('(min-monochrome: 0)')).toBe(38);
    expect(Object.keys(raw.matches)).toEqual(queries);
    expect(raw.matches).toMatchObject({
      '(prefers-color-scheme: dark)': true,
      '(prefers-color-scheme: light)': false,
      '(pointer: fine)': true,
      '(pointer: none)': false,
      '(min-monochrome: 0)': false,
    });
    expect(Object.values(raw.matches).filter(Boolean)).toHaveLength(3);
    expect(raw.unparsed).toContain('(prefers-reduced-data: no-preference)');
    expect(raw.unparsed).not.toContain('(pointer: none)');
    expect(raw.colorBits).toBe(8);
    expect(raw.monochrome).toBeNull();
    expect(raw.resolutionDppx).toBe(1.25);
  });

  it('searches the monochrome depth as FingerprintJS does', async () => {
    const depth = async (monochrome: number) =>
      (
        await mediaQueriesCollector.collect(
          fakeContext({ matchMedia: matchMedia({ monochrome, color: 0 }) }),
        )
      ).monochrome;
    expect(await depth(0)).toBe(0);
    expect(await depth(8)).toBe(8);
    expect(await depth(200)).toBe(101);
  });

  it('records null for a query whose evaluation throws', async () => {
    const inner = matchMedia({ pointer: 'fine' });
    const raw = await mediaQueriesCollector.collect(
      fakeContext({
        matchMedia: (query: string) => {
          if (query === '(hover: hover)') throw new TypeError('boom');
          return inner(query);
        },
      }),
    );
    expect(raw.matches['(hover: hover)']).toBeNull();
    expect(raw.matches['(pointer: fine)']).toBe(true);
  });

  it('is unsupported without matchMedia', () => {
    expect(mediaQueriesCollector.supports?.(fakeEnvironment({}))).toBe(false);
  });
});

describe('css.supports', () => {
  it('keeps the conditions the engine accepts and survives throwing probes', async () => {
    const raw = await supportsCollector.collect(
      fakeContext({
        CSS: {
          supports(condition: string) {
            if (condition.startsWith('at-rule')) throw new SyntaxError('unknown function');
            return condition.startsWith('selector(') || condition === 'text-wrap: balance';
          },
        },
      }),
    );
    expect(raw.supported).toContain('selector(:has(a))');
    expect(raw.supported).toContain('text-wrap: balance');
    expect(raw.supported).not.toContain('at-rule(@scope)');
    expect(raw.supported).not.toContain('text-wrap: pretty');
  });
});

describe('DOM-based CSS collectors', () => {
  it('are unsupported without a document (workers, tests without DOM)', () => {
    const env = fakeEnvironment({});
    for (const collector of [
      systemColorsCollector,
      systemFontsCollector,
      layoutDefaultsCollector,
    ]) {
      expect(collector.supports?.(env), collector.id).toBe(false);
    }
  });

  it('probe 42 system colours in two colour schemes', () => {
    const keywords = systemColorsCollector.params?.keywords as string[];
    expect(keywords).toHaveLength(42);
    expect(new Set(keywords).size).toBe(42);
  });
});
