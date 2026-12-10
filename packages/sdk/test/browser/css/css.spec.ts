import { isDeepStrictEqual } from 'node:util';
import type { Frame } from '@playwright/test';
import type { RunReport, SignalId } from '../../../src/index.js';
import { expect, type Harness, test } from '../harness.js';
import {
  comparable,
  GEOMETRY_IDS,
  type GeometryRecord,
  pixelRatio,
  recordOf,
  runWithStyle,
  snapped,
  TINY_SCALING,
  UNSCALED_BOX,
} from './geometry.js';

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

/**
 * Review finding sdk-env-css-r3-2: zoom and transforms on body scaled every width and height of the
 * probes. They do not reach the probe host, which is a child of the root element.
 */
const BODY_SCALING = ['body { zoom: 0.8 }', 'body { zoom: 1.5 }', 'body { transform: scale(0.5) }'];

/** On the root element they reach the probes, and `probeBox` records it. */
const ROOT_SCALING: ReadonlyArray<readonly [string, { width: number; height: number }]> = [
  ['html { zoom: 1.5 }', { width: 1500, height: 150 }],
  ['html { zoom: 0.8 }', { width: 800, height: 80 }],
  ['html { transform: scale(1.5) }', { width: 1500, height: 150 }],
];

/**
 * Review finding sdk-env-css-r4-1: in Firefox and WebKit root zoom changes the computed font sizes
 * too, by the rounding residue of zooming the size and reversing it for getComputedStyle. Measured:
 * Firefox at 1.33 16.0025px, 12.995px and 12.005px for 16px, 13px and 12px; WebKit at 0.8 a
 * monospace size of 13.000001px and at 0.9 keyword sizes of 11.999999px. Chromium's stay as they are.
 */
const ROOT_ZOOMS = [0.8, 0.9, 1.33];

interface FontKeyword {
  readonly keyword: string;
  readonly family: string | null;
  readonly size: string | null;
  readonly weight: string | null;
  readonly style: string | null;
}

/** The computed font values of a record, which W1-contract once declared comparable at any scale. */
function fontValues(id: SignalId, record: GeometryRecord): unknown {
  if (id === 'css.layout-defaults') {
    const { defaultFontSize, defaultFontFamily, defaultMonospaceFontSize } = record;
    return { defaultFontSize, defaultFontFamily, defaultMonospaceFontSize };
  }
  return (record.keywords as FontKeyword[]).map(({ keyword, family, size, weight, style }) => ({
    keyword,
    family,
    size,
    weight,
    style,
  }));
}

/**
 * Review finding sdk-env-css-r4-2: the embedding page's zoom reaches an SDK in a frame. Chromium
 * and Firefox lay the frame out at the zoomed scale, so text and controls change while CSS px boxes
 * in it measure exactly (under html zoom 1.5, Chromium's input-text is 170 × 21.33 instead of
 * 177 × 21); WebKit scales the frame by the inverse.
 */
const EMBEDDER_ZOOM = ['html { zoom: 1.5 }', 'body { zoom: 0.8 }'];

/** Loads the SDK into a same-origin srcdoc frame of the harness page. */
async function openFrame(harness: Harness): Promise<Frame> {
  const element = await harness.page.evaluateHandle(() => {
    const iframe = document.createElement('iframe');
    iframe.srcdoc =
      '<!doctype html><html lang="en"><head><script type="module">' +
      "import * as sdk from '/sdk/index.js'; window.__nunchiSdk = sdk;" +
      '</script></head><body></body></html>';
    document.body.appendChild(iframe);
    return iframe;
  });
  const frame = await element.asElement()?.contentFrame();
  if (!frame) throw new Error('the srcdoc frame did not attach');
  await frame.waitForFunction(() => window.__nunchiSdk !== undefined);
  return frame;
}

/** Runs the geometry collectors in `frame` with the SDK loaded there. */
function runInFrame(frame: Frame): Promise<RunReport> {
  return frame.evaluate((ids) => {
    const sdk = window.__nunchiSdk;
    if (!sdk) throw new Error('SDK not loaded in the frame');
    return sdk.runCollectors(
      sdk.collectors.filter((c) => ids.includes(c.id)),
      {
        env: sdk.currentEnvironment(),
        context: 'window',
        consentTier: 'T1',
        grantedPermissions: [],
      },
    );
  }, GEOMETRY_IDS);
}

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
  }) => {
    await harness.open();
    const plain = await harness.run({ ids: GEOMETRY_IDS });
    for (const id of GEOMETRY_IDS) {
      expect(recordOf(plain, id).probeBox, id).toEqual(UNSCALED_BOX);
    }
    for (const css of BODY_SCALING) {
      const scaled = await runWithStyle(harness, css);
      for (const id of GEOMETRY_IDS) {
        expect.soft(recordOf(scaled, id), `${id}, ${css}`).toEqual(recordOf(plain, id));
      }
    }
    for (const [css, box] of ROOT_SCALING) {
      const scaled = await runWithStyle(harness, css);
      for (const id of GEOMETRY_IDS) {
        expect.soft(recordOf(scaled, id).probeBox, `${id}, ${css}`).toEqual(box);
      }
    }
    await harness.expectClean();
  });

  test('leave out the probes of fonts the page declares faces for', async ({ harness, page }) => {
    // Review finding sdk-env-css-r5-3: @font-face rules apply inside shadow trees, so a face named
    // like a font of a probe replaced it: Arial in Chromium's controls and keywords, FangSong in
    // every engine.
    await harness.open();
    const plain = await harness.run({ ids: GEOMETRY_IDS });
    for (const id of GEOMETRY_IDS) expect(recordOf(plain, id).skippedFonts, id).toEqual([]);
    await page.addStyleTag({
      content: ['Arial', 'FangSong', '"Page Only"']
        .map((name) => `@font-face { font-family: ${name}; src: local("Georgia") }`)
        .join(''),
    });
    // Twice: the first run would start loading the faces, the second measure them.
    await harness.run({ ids: GEOMETRY_IDS });
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    const faced = await harness.run({ ids: GEOMETRY_IDS });
    const unmeasured = { width: null, height: null };
    const without = <T>(entries: unknown, skip: (entry: T) => boolean) =>
      (entries as T[]).map((entry) => (skip(entry) ? { ...entry, ...unmeasured } : entry));

    const fonts = recordOf(plain, 'css.system-fonts');
    const fontsWithFaces = recordOf(faced, 'css.system-fonts');
    const arial = ({ family }: FontKeyword) => family === 'Arial';
    const hasArial = (fonts.keywords as FontKeyword[]).some(arial);
    expect(fontsWithFaces).toEqual({
      ...fonts,
      keywords: without(fonts.keywords, arial),
      families: without(fonts.families, ({ family }: FontKeyword) => family === 'fangsong'),
      skippedFonts: hasArial ? ['Arial', 'fangsong'] : ['fangsong'],
    });
    // Only Chromium sets controls in Arial, and which ones depends on the platform: every control
    // is either measured as on the plain page or not at all.
    const layout = recordOf(plain, 'css.layout-defaults');
    const layoutWithFaces = recordOf(faced, 'css.layout-defaults');
    type Control = { control: string; width: number | null };
    const controls = layoutWithFaces.controls as Control[];
    const skipped = new Set(controls.filter((c) => c.width === null).map((c) => c.control));
    expect(layoutWithFaces).toEqual({
      ...layout,
      controls: without(layout.controls, ({ control }: Control) => skipped.has(control)),
      skippedFonts: skipped.size > 0 ? ['Arial'] : [],
    });
    await harness.expectClean();
  });

  test('never download a font the page declares and does not use', async ({ harness, page }) => {
    // Review finding sdk-env-css-r5-3: laying out a probe of an Arial face with a url() started it.
    await harness.open();
    const plain = await harness.run({ ids: GEOMETRY_IDS });
    const keywords = recordOf(plain, 'css.system-fonts').keywords as FontKeyword[];
    const names = new Set([
      ...['Arial', 'FangSong', 'Gulim', 'Times', '"Times New Roman"', '"MS Shell Dlg 2"'],
      recordOf(plain, 'css.layout-defaults').defaultFontFamily as string,
      ...keywords.map(({ family }) => family as string),
    ]);
    // A new document, as on a first visit, that itself uses no font at all.
    await harness.open();
    await page.addStyleTag({
      content: [...names]
        .map((name) => `@font-face { font-family: ${name}; src: url("/unused-face.woff2") }`)
        .join('body { display: none }'),
    });
    const faced = await harness.run({ ids: PROBE_IDS });
    expect(recordOf(faced, 'css.system-fonts').skippedFonts).toContain('fangsong');
    await page.waitForTimeout(300);
    expect(harness.requests.filter((url) => url.includes('unused-face'))).toEqual([]);
    await harness.expectClean();
  });

  test('give the same sizes in layout units wherever the root is moved', async ({
    harness,
    browserName,
  }) => {
    // Review finding sdk-env-css-r5-2: a translation of the root leaves the reference box as it is
    // and changes other sizes by float rounding (Chromium: input-text height 21 to 20.999998px), so
    // W5 compares sizes snapped to layout units, not bit for bit.
    await harness.open();
    const dpr = await pixelRatio(harness);
    const plain = await harness.run({ ids: GEOMETRY_IDS });
    for (const css of ['translateY(0.1px)', 'translate(0.3px, 0.77px)']) {
      const moved = await runWithStyle(harness, `html { transform: ${css} }`);
      for (const id of GEOMETRY_IDS) {
        const record = recordOf(moved, id);
        expect.soft(comparable(record, dpr), `${id}, ${css}`).toBe(true);
        expect
          .soft(snapped(record, browserName, dpr), `${id}, ${css}`)
          .toEqual(snapped(recordOf(plain, id), browserName, dpr));
      }
    }
    await harness.expectClean();
  });

  test('flag root scaling too small for a rounded ratio or a small box to show', async ({
    harness,
  }) => {
    await harness.open();
    const dpr = await pixelRatio(harness);
    const plain = await harness.run({ ids: GEOMETRY_IDS });
    for (const id of GEOMETRY_IDS) {
      expect(comparable(recordOf(plain, id), dpr), `${id} unscaled`).toBe(true);
    }
    for (const css of TINY_SCALING) {
      const scaled = await runWithStyle(harness, css);
      for (const id of GEOMETRY_IDS) {
        expect.soft(comparable(recordOf(scaled, id), dpr), `${id}, ${css}`).toBe(false);
      }
    }
    await harness.expectClean();
  });

  test('flag every root-zoomed record, whose computed font sizes change too', async ({
    harness,
  }, testInfo) => {
    await harness.open();
    const dpr = await pixelRatio(harness);
    const plain = await harness.run({ ids: GEOMETRY_IDS });
    for (const id of GEOMETRY_IDS) {
      expect(comparable(recordOf(plain, id), dpr), `${id} unscaled`).toBe(true);
    }
    for (const zoom of ROOT_ZOOMS) {
      const zoomed = await runWithStyle(harness, `html { zoom: ${zoom} }`);
      for (const id of GEOMETRY_IDS) {
        const record = recordOf(zoomed, id);
        const fonts = fontValues(id, record);
        const label = `${id}, html zoom ${zoom}`;
        // The gate flags every zoomed record, the ones whose computed fonts changed among them: W5
        // compares no field of them.
        const changed = !isDeepStrictEqual(fonts, fontValues(id, recordOf(plain, id)));
        expect.soft(comparable(record, dpr), `${label}, fonts changed: ${changed}`).toBe(false);
        testInfo.annotations.push({ type: label, description: JSON.stringify(fonts) });
      }
    }
    await harness.expectClean();
  });

  test('mark the records of an SDK in a frame, where the box misses the embedding page zoom', async ({
    harness,
  }) => {
    await harness.open();
    const dpr = await pixelRatio(harness);
    const top = await harness.run({ ids: GEOMETRY_IDS });
    for (const id of GEOMETRY_IDS) {
      expect(recordOf(top, id).framed, id).toBe(false);
      expect(comparable(recordOf(top, id), dpr), id).toBe(true);
    }
    const frame = await openFrame(harness);
    for (const css of ['', ...EMBEDDER_ZOOM]) {
      // The embedder lays itself out, and so the frame, at the new zoom before the frame measures.
      await harness.page.evaluate(async (text) => {
        const style = document.getElementById('embedder') ?? document.createElement('style');
        style.id = 'embedder';
        style.textContent = text;
        document.head.appendChild(style);
        void document.body.offsetWidth;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }, css);
      const framed = await runInFrame(frame);
      for (const id of GEOMETRY_IDS) {
        const label = `${id}, ${css || 'no zoom'}`;
        expect.soft(framed.results.find((r) => r.id === id)?.ok, label).toBe(true);
        expect.soft(recordOf(framed, id).framed, label).toBe(true);
        expect.soft(comparable(recordOf(framed, id), dpr), label).toBe(false);
      }
    }
    // A page script can replace window.parent ([Replaceable]), not window.top: the SDK of the top
    // page stays unframed.
    await harness.page.evaluate(() => {
      Object.assign(window, { parent: null });
    });
    const replaced = await harness.run({ ids: GEOMETRY_IDS });
    for (const id of GEOMETRY_IDS) expect.soft(recordOf(replaced, id).framed, id).toBe(false);
    await harness.expectClean();
  });
});
