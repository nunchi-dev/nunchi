import { describe, expect, it } from 'vitest';
import { layoutDefaultsCollector } from '../../../src/collectors/css/layout-defaults.js';
import { mediaQueriesCollector } from '../../../src/collectors/css/media-queries.js';
import { supportsCollector } from '../../../src/collectors/css/supports.js';
import { systemColorsCollector } from '../../../src/collectors/css/system-colors.js';
import { systemFontsCollector } from '../../../src/collectors/css/system-fonts.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

/** matchMedia over a fixed environment: unknown features serialise to "not all". */
function matchMedia(env: Record<string, string | number>) {
  return (query: string) => {
    const match = /^\((min-)?([a-z-]+): ([^)]+)\)$/.exec(query);
    if (!match) return { media: 'not all', matches: false };
    const [, min, feature, value] = match as unknown as [
      string,
      string | undefined,
      string,
      string,
    ];
    if (!(feature in env)) return { media: 'not all', matches: false };
    const actual = env[feature];
    const matches = min ? Number(actual) >= Number.parseFloat(value) : String(actual) === value;
    return { media: query, matches };
  };
}

describe('css.media-queries', () => {
  it('records matching and unparsed queries and binary-searches numeric features', async () => {
    const raw = await mediaQueriesCollector.collect(
      fakeContext({
        matchMedia: matchMedia({
          'prefers-color-scheme': 'dark',
          pointer: 'fine',
          'any-pointer': 'fine',
          color: 8,
          monochrome: 0,
          resolution: 1.25,
        }),
      }),
    );
    expect(raw.matched).toEqual([
      '(prefers-color-scheme: dark)',
      '(pointer: fine)',
      '(any-pointer: fine)',
    ]);
    expect(raw.unparsed).toContain('(prefers-reduced-data: no-preference)');
    expect(raw.unparsed).not.toContain('(pointer: none)');
    expect(raw.colorBits).toBe(8);
    expect(raw.monochromeBits).toBe(0);
    expect(raw.resolutionDppx).toBe(1.25);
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
