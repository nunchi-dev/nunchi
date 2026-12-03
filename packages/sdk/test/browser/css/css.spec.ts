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

/** The CSS collectors that measure probe elements; the other two only call APIs. */
const PROBE_IDS: SignalId[] = ['css.system-colors', 'css.system-fonts', 'css.layout-defaults'];

/**
 * Page styles that must not reach the probes (finding sdk-env-css-2): the Nunchi demo's rules for
 * controls, rules common on other sites (inherited text styles, <code> and <textarea> rules, an
 * !important colour), an !important rule that matches the probe host itself, and right-to-left
 * text, which `all` does not reset (it narrows WebKit's text and date inputs). Review round 2:
 * custom properties and an @property registration, which reach every element and counted as
 * computed properties. Review round 3: absolute font sizes on html and body, with which WebKit kept
 * the probe host's 16px from `all: initial` as a fixed size instead of `medium`, so the
 * monospace span did not switch to its own default size.
 */
const PAGE_STYLES = `
*, *::before, *::after { box-sizing: border-box }
button { font: inherit; min-height: 2.75rem; padding: .55rem 1rem; border: 1px solid transparent }
input[type="text"], select {
  font: inherit; min-height: 2.75rem; padding: .4rem .6rem; border: 1px solid #888
}
body { font-weight: 700; letter-spacing: .05em; text-transform: uppercase; word-spacing: 4px }
code { font-size: .875em }
textarea { width: 100%; padding: 8px }
* { color: red !important }
div { font-size: 20px !important; line-height: 3 !important }
html { direction: rtl }
html { font: 16px/1.5 sans-serif }
body { font-size: 14px }
:root { --page: #fff; --ink: #111; --radius: 4px }
@property --registered { syntax: '<length>'; inherits: true; initial-value: 0px }
`;

/** The probe collectors that record geometry. */
const GEOMETRY_IDS: SignalId[] = ['css.system-fonts', 'css.layout-defaults'];

/**
 * Review finding sdk-env-css-r3-2: zoom and transforms on body scaled every width and height of the
 * probes. They do not reach the probe host, which is a child of the root element.
 */
const BODY_SCALING = ['body { zoom: 0.8 }', 'body { zoom: 1.5 }', 'body { transform: scale(0.5) }'];

/** On the root element they reach the probes (also in an iframe), and `probeScale` records it. */
const ROOT_SCALING: ReadonlyArray<readonly [string, { x: number; y: number }]> = [
  ['html { zoom: 1.5 }', { x: 1.5, y: 1.5 }],
  ['html { zoom: 0.8 }', { x: 0.8, y: 0.8 }],
  ['html { transform: scale(1.5) }', { x: 1.5, y: 1.5 }],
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

  test('record browser defaults whatever styles the page has', async ({ harness, page }) => {
    await harness.open();
    const body = () => page.evaluate(() => document.body.outerHTML);
    const untouched = await body();
    const plain = await harness.run({ ids: PROBE_IDS });
    await page.addStyleTag({ content: PAGE_STYLES });
    // Review finding sdk-env-css-r2-2: in Firefox the page's language picked the default fonts,
    // the monospace size and the line heights of the probes.
    await page.evaluate(() => {
      document.documentElement.lang = 'ko';
    });
    const styled = await harness.run({ ids: PROBE_IDS });
    for (const id of PROBE_IDS) {
      const before = plain.results.find((r) => r.id === id);
      const after = styled.results.find((r) => r.id === id);
      expect(before?.ok, `${id}: ${JSON.stringify(before?.err)}`).toBe(true);
      expect.soft(after?.raw, id).toEqual(before?.raw);
    }
    expect(await body(), 'nothing stays in the page').toBe(untouched);
    await harness.expectClean();
  });

  test('keep zoom and transforms of body out of the geometry, and record those of the root', async ({
    harness,
    page,
  }) => {
    await harness.open();
    const plain = await harness.run({ ids: GEOMETRY_IDS });
    for (const id of GEOMETRY_IDS) {
      expect(raw<{ probeScale: unknown }>(plain, id).probeScale, id).toEqual({ x: 1, y: 1 });
    }
    const runWith = async (css: string) => {
      await page.evaluate((text) => {
        const style = document.createElement('style');
        style.id = 'scaling';
        style.textContent = text;
        document.head.appendChild(style);
      }, css);
      try {
        return await harness.run({ ids: GEOMETRY_IDS });
      } finally {
        await page.evaluate(() => document.getElementById('scaling')?.remove());
      }
    };
    for (const css of BODY_SCALING) {
      const scaled = await runWith(css);
      for (const id of GEOMETRY_IDS) {
        const before = plain.results.find((r) => r.id === id)?.raw;
        expect.soft(scaled.results.find((r) => r.id === id)?.raw, `${id}, ${css}`).toEqual(before);
      }
    }
    for (const [css, scale] of ROOT_SCALING) {
      const scaled = await runWith(css);
      for (const id of GEOMETRY_IDS) {
        const probeScale = raw<{ probeScale: unknown }>(scaled, id).probeScale;
        expect.soft(probeScale, `${id}, ${css}`).toEqual(scale);
      }
    }
    await harness.expectClean();
  });
});
