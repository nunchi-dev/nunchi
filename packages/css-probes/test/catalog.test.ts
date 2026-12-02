import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CATALOG_V1 } from '../src/catalog-v1.js';
import { decode } from '../src/decode.js';
import { catalogDocument } from '../src/generate.js';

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
    const cases: { name: string; hits: number[] }[] = [
      {
        name: 'desktop-chromium-like',
        hits: ids(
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
          'measure.scrollbar.84-86',
        ),
      },
      { name: 'remote-fonts-blocked', hits: ids('control.background', 'supports.has') },
      { name: 'nothing-loaded', hits: [] },
      { name: 'preload-everything', hits: doc.bits.map((b) => b.bit) },
      { name: 'unknown-bits', hits: [0, 0, 99999] },
    ];
    const vectors = cases.map((c) => ({ ...c, result: decode(doc, c.hits) }));
    checkFile(vectorsFile, json({ catalog: doc.catalog, version: doc.version, vectors }));
  });
});
