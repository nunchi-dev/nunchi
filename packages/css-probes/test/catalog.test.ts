import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOG_V1 } from '../src/catalog-v1.js';
import { CUT_OFF_PATH, decode } from '../src/decode.js';
import { catalogDocument, intervals } from '../src/generate.js';

// The catalog document is committed so that the Go server (server/internal/cssprobe) can load
// it without a Node toolchain, and the decode vectors pin the decoder both languages implement.
// Regenerate with: UPDATE_CATALOG=1 pnpm --filter @nunchi/css-probes test
const update = process.env.UPDATE_CATALOG === '1';
const catalogFile = new URL('../generated/nunchi-css.v1.json', import.meta.url);
const vectorsFile = new URL('../generated/nunchi-css.v1.vectors.json', import.meta.url);

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function checkFile(file: URL, expected: string) {
  if (update) writeFileSync(file, expected);
  expect(readFileSync(file, 'utf8'), `${file.pathname} is stale; run with UPDATE_CATALOG=1`).toBe(
    expected,
  );
}

// Review round 1, css-probes-4: a client without lh support must not share an interval with any
// client that supports it. The declaration width:100lh is dropped and the 1px fallback stays.
describe('serif-lh measurement', () => {
  const group = CATALOG_V1.groups.find(
    (g) => g.kind === 'container' && g.group === 'measure.serif-lh',
  );
  if (group?.kind !== 'container') throw new Error('no measure.serif-lh');
  const conditions = intervals(group.bounds ?? []);
  const intervalOf = (width: number) => {
    const bounds = group.bounds ?? [];
    const i = bounds.findIndex((b) => width < b);
    return conditions[i === -1 ? bounds.length : i]?.[0];
  };

  it('falls back to 1px without lh', () => {
    expect(group.style.startsWith('width:1px;width:100lh;')).toBe(true);
  });

  it('gives the fallback an interval no real line height reaches', () => {
    const fallback = intervalOf(1);
    expect(fallback).toBe('lt-100');
    // A 16px font's normal line height lies between 1 and 2.5 times its size.
    for (let w = 1600; w <= 4000; w += 25) expect(intervalOf(w), `${w}px`).not.toBe(fallback);
    // Korean Windows (default serif: 23px line height) and the old 4000px auto width no longer
    // share an interval with the fallback.
    expect(intervalOf(2300)).toBe('ge-2200');
  });
});

describe('committed catalog', () => {
  const doc = catalogDocument(CATALOG_V1);

  it('matches the generator', () => {
    checkFile(catalogFile, json(doc));
  });

  it('matches the decode vectors', () => {
    const ids = (...names: string[]) =>
      names.map((n) => {
        const b = doc.bits.find((x) => x.id === n);
        if (!b) throw new Error(n);
        return b.bit;
      });
    // Hits of a desktop Chromium client; the frame-missing variant drops the probe frame's bits.
    const desktop = ids(
      'control.background',
      'control.font',
      'media.prefers-color-scheme.light',
      'media.pointer.fine',
      'media.pointer.any-fine',
      'media.hover.hover',
      'media.hover.any-hover',
      'media.scripting.enabled',
      'media.display-mode.browser',
      'media.color-gamut.srgb',
      'media.resolution.1-1.25',
      'supports.has',
      'supports.container-queries',
      'font.local.ubuntu',
      'image-set.resolution.1x',
      'image-set.type.avif',
      'measure.serif-ch.790-810',
      'control.frame',
      'measure.scrollbar.84-86',
    );
    const frameBits = new Set(
      doc.bits
        .filter((b) => b.id === 'control.frame' || b.control === 'control.frame')
        .map((b) => b.bit),
    );
    const cases: { name: string; hits: number[]; cutOff?: true }[] = [
      { name: 'desktop-chromium-like', hits: desktop },
      // The probe frame did not load (review round 3, css-probes-3): its measurement is left out.
      {
        name: 'frame-missing',
        hits: ids('control.background', 'control.font', 'measure.serif-ch.790-810'),
      },
      // The page's controls loaded and the probe frame did not (its token left in place, frames
      // removed or blocked): every value but the scrollbar measurement is read, and
      // controlsLoaded is false, so consumers check the values they use (W5's R25).
      {
        name: 'desktop-chromium-like-frame-missing',
        hits: desktop.filter((bit) => !frameBits.has(bit)),
      },
      // Firefox before the probe root carried a language (review round 3, css-probes-r3-1):
      // the serif and monospace measurements loaded the interval of an earlier layout too.
      {
        name: 'two-intervals',
        hits: ids(
          'control.background',
          'control.font',
          'measure.serif-ch.790-810',
          'measure.serif-ch.860-920',
          'measure.sans-serif-ch.880-888',
          'measure.monospace-ch.850-900',
          'measure.monospace-ch.lt-850',
          'control.frame',
          'measure.scrollbar.ge-100',
        ),
      },
      // Without the background control, measurements are not read, so none is unstable.
      {
        name: 'two-intervals-without-control',
        hits: ids('control.font', 'measure.serif-ch.790-810', 'measure.serif-ch.860-920'),
      },
      { name: 'remote-fonts-blocked', hits: ids('control.background', 'supports.has') },
      { name: 'nothing-loaded', hits: [] },
      { name: 'preload-everything', hits: doc.bits.map((b) => b.bit) },
      { name: 'unknown-bits', hits: [0, 0, 99999] },
      // The page cut the loads off after its time limit (issue #83) when only the first had
      // arrived: the bits that did not load are left out instead of reading false.
      { name: 'cut-off', hits: desktop.slice(0, 6), cutOff: true },
      // Cut off before the frame loaded: its measurement is left out as without a cut.
      {
        name: 'cut-off-frame-missing',
        hits: desktop.filter((bit) => !frameBits.has(bit)),
        cutOff: true,
      },
    ];
    const vectors = cases.map((c) => ({ ...c, result: decode(doc, c.hits, { cutOff: c.cutOff }) }));
    checkFile(
      vectorsFile,
      json({ catalog: doc.catalog, version: doc.version, cutOffPath: CUT_OFF_PATH, vectors }),
    );
  });
});
