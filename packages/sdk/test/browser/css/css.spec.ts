import type { RunReport, SignalId } from '../../../src/index.js';
import { expect, test } from '../harness.js';

const raw = <T>(report: RunReport, id: SignalId) =>
  report.results.find((r) => r.id === id)?.raw as T;

const CSS_IDS: SignalId[] = [
  'css.media-queries',
  'css.system-colors',
  'css.system-fonts',
  'css.layout-defaults',
  'css.supports',
];

test.describe('css collectors (C1–C5)', () => {
  test('follow emulated media features', async ({ harness, page }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await harness.open();
    const report = await harness.run({ ids: ['css.media-queries'] });
    const queries = raw<{
      matches: Record<string, boolean | null>;
      unparsed: string[];
      resolutionDppx: number;
    }>(report, 'css.media-queries');
    expect(queries.matches).toMatchObject({
      '(prefers-color-scheme: dark)': true,
      '(prefers-color-scheme: light)': false,
      '(prefers-reduced-motion: reduce)': true,
      '(prefers-reduced-motion: no-preference)': false,
    });
    expect(Object.values(queries.matches)).not.toContain(null);
    expect(queries.unparsed).not.toContain('(prefers-color-scheme: dark)');
    const ratio = await page.evaluate(() => devicePixelRatio);
    expect(queries.resolutionDppx).toBeCloseTo(ratio, 2);
    await harness.expectClean();
  });

  test('read system colours, fonts, control geometry and feature support', async ({ harness }) => {
    await harness.open();
    const report = await harness.run({ ids: CSS_IDS });
    for (const result of report.results) {
      expect(result.ok, `${result.id}: ${JSON.stringify(result.err)}`).toBe(true);
    }
    const colors = raw<{
      light: Record<string, string | null>;
      dark: Record<string, string | null>;
    }>(report, 'css.system-colors');
    expect(Object.keys(colors.light)).toHaveLength(42);
    expect(colors.light.Canvas).toBe('rgb(255, 255, 255)');
    expect(colors.light.CanvasText).toBe('rgb(0, 0, 0)');
    const fonts = raw<{ families: Array<{ family: string; width: number }> }>(
      report,
      'css.system-fonts',
    );
    for (const family of fonts.families) expect(family.width, family.family).toBeGreaterThan(0);
    const layout = raw<{ controls: Array<{ control: string; width: number }> }>(
      report,
      'css.layout-defaults',
    );
    expect(layout.controls.find((c) => c.control === 'input-text')?.width).toBeGreaterThan(50);
    const supports = raw<{ supported: string[] }>(report, 'css.supports');
    expect(supports.supported).toContain('selector(:has(a))');
    await harness.expectClean();
  });
});
