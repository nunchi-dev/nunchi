// Records of the collectors that measure probe geometry (css.system-fonts, css.layout-defaults),
// and the rules by which W5 compares them (W1-contract §7).
import type { RunReport, SignalId } from '../../../src/index.js';
import type { Harness } from '../harness.js';

/** The probe collectors that record geometry. */
export const GEOMETRY_IDS: SignalId[] = ['css.system-fonts', 'css.layout-defaults'];

/** A record of css.system-fonts or css.layout-defaults. */
export interface GeometryRecord {
  readonly probeBox: { readonly width: number; readonly height: number } | null;
  readonly framed: boolean;
  readonly [field: string]: unknown;
}

/** The reference box as the engines measure it at scale 1 where nothing scales the probes. */
export const UNSCALED_BOX = { width: 1000, height: 100 };

/**
 * W5's gate (W1-contract §7): the record's fields are comparable only in an unscaled box and
 * outside frames.
 */
export const comparable = (record: GeometryRecord) =>
  record.framed === false &&
  record.probeBox?.width === UNSCALED_BOX.width &&
  record.probeBox?.height === UNSCALED_BOX.height;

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
export function snapped(record: GeometryRecord, browserName: string, devicePixelRatio: number) {
  const units = unitsPerPx(browserName, devicePixelRatio);
  return JSON.parse(
    JSON.stringify(record, (_, value: unknown) =>
      typeof value === 'number' ? Math.round(value * units) : value,
    ),
  ) as unknown;
}
