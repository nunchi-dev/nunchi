// Records of the collectors that measure probe geometry (css.system-fonts, css.layout-defaults),
// and the rules by which W5 compares them (W1-contract §7).
import type { RunReport, SignalId } from '../../../src/index.js';
import type { Harness } from '../harness.js';

/** The probe collectors that record geometry. */
export const GEOMETRY_IDS: SignalId[] = ['css.system-fonts', 'css.layout-defaults'];

/** A record of css.system-fonts or css.layout-defaults. */
export interface GeometryRecord {
  readonly probeBox: { readonly width: number; readonly height: number } | null;
  readonly devicePixelRatio: number | null;
  readonly framed: boolean;
  readonly [field: string]: unknown;
}

/** The reference box as the engines measure it at scale 1 where nothing scales the probes. */
export const UNSCALED_BOX = { width: 1000, height: 100 };

/** The gap between float32 numbers of the magnitude of `size`. */
const float32Ulp = (size: number) => 2 ** (Math.floor(Math.log2(size)) - 23);

/**
 * W5's gate (W1-contract §7): the record's fields are comparable only in an unscaled box and
 * outside frames. The box may be off by one layout unit of 1/64 device pixel and a float32 ulp: at
 * some device scales Chromium measures it so on a plain page (review finding sdk-env-css-r5-1).
 */
export function comparable(record: GeometryRecord): boolean {
  const { probeBox: box, devicePixelRatio } = record;
  if (!devicePixelRatio) return false;
  const unscaled = (measured: number, size: number) =>
    Math.abs(measured - size) <= 1 / 64 / devicePixelRatio + float32Ulp(size);
  return (
    record.framed === false &&
    box !== null &&
    unscaled(box.width, UNSCALED_BOX.width) &&
    unscaled(box.height, UNSCALED_BOX.height)
  );
}

/** The page's devicePixelRatio, as each record should hold it. */
export const pixelRatio = (harness: Harness) =>
  harness.page.evaluate(() => window.devicePixelRatio);

/**
 * Review finding sdk-env-css-r4-3: root transforms and zoom that ratios rounded to 4 decimals, or a
 * 100 × 50 reference box, did not show, while larger probes moved by a layout unit. Measured with
 * the 100 × 50 box: rotate(0.001deg) changed Chromium's and WebKit's line heights and controls with
 * a scale rounded to 1; in Firefox the box stayed exact under rotate(0.001deg) and scale(1.00003)
 * while the system-ui span grew from 43 to 43.0167px; under zoom 1.0001 it stayed exact in Chromium
 * (progress 160 to 160.0156px) and WebKit (text widths).
 */
export const TINY_SCALING = [
  'html { transform: rotate(0.001deg) }',
  'html { transform: scale(1.00003) }',
  'html { zoom: 1.0001 }',
];

export const recordOf = (report: RunReport, id: SignalId) =>
  report.results.find((r) => r.id === id)?.raw as GeometryRecord;

/** Runs the geometry collectors in the page with `css` added, then removes it again. */
export async function runWithStyle(harness: Harness, css: string): Promise<RunReport> {
  await harness.page.evaluate((text) => {
    const style = document.createElement('style');
    style.id = 'scaling';
    style.textContent = text;
    document.head.appendChild(style);
  }, css);
  try {
    return await harness.run({ ids: GEOMETRY_IDS });
  } finally {
    await harness.page.evaluate(() => document.getElementById('scaling')?.remove());
  }
}

/**
 * Sizes in layout units per CSS px, as W5 snaps them before it compares two records: Firefox lays
 * out in 1/60px, Chromium in 1/64 of a device pixel; WebKit's text widths can lie halfway between
 * two of its 1/64px units.
 */
const unitsPerPx = (browserName: string, devicePixelRatio: number) =>
  browserName === 'firefox' ? 60 : browserName === 'chromium' ? 64 * devicePixelRatio : 128;

/** The record with every number (all of them are sizes or counts) in whole layout units. */
export function snapped(record: GeometryRecord, browserName: string) {
  const units = unitsPerPx(browserName, record.devicePixelRatio ?? Number.NaN);
  return JSON.parse(
    JSON.stringify(record, (_, value: unknown) =>
      typeof value === 'number' ? Math.round(value * units) : value,
    ),
  ) as unknown;
}
