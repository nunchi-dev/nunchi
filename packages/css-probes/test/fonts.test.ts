import { describe, expect, it } from 'vitest';
import { CATALOG_V1 } from '../src/catalog-v1.js';
import type { FontProbe } from '../src/types.js';
import { scanFonts } from './fontnames.js';

// Review round 1, css-probes-1: local() matches a face's full name (name ID 4) or PostScript name
// (name ID 6), never a family name alone, so "Yu Gothic" never matched the Windows face "Yu Gothic
// Regular". Every probe is checked against the fonts installed wherever the tests run: when its
// family is installed, one of its names must be a name of one of the family's faces. Variable
// fonts are left to browser checks, because platforms name their instances from the STAT table.
const fonts: FontProbe[] = CATALOG_V1.groups.flatMap((g) =>
  g.kind === 'font-local' ? g.fonts : [],
);
const lower = (s: string) => s.toLowerCase();

// A CI runner names the probed families it ships (comma-separated), so that they are checked
// there and never skipped silently: the macOS job declares the macOS fonts.
const expected = (process.env.NUNCHI_EXPECT_FONT_FAMILIES ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

describe('font probes', () => {
  it('list names of the probed family', () => {
    for (const f of fonts) {
      expect(f.local.length, f.suffix).toBeGreaterThan(0);
      expect(new Set(f.local.map(lower)).size, f.suffix).toBe(f.local.length);
    }
  });

  it('match a face of every installed family', () => {
    const scan = scanFonts();
    const faces = scan.faces.filter((f) => !f.variable);
    const unreadable =
      scan.unreadable.length > 0 ? `; unreadable: ${scan.unreadable.join(', ')}` : '';
    const checked: string[] = [];
    for (const font of fonts) {
      const family = faces.filter((f) => f.families.some((x) => lower(x) === lower(font.family)));
      if (family.length === 0) continue;
      checked.push(font.family);
      const names = new Set(family.flatMap((f) => f.names.map(lower)));
      expect(
        font.local.some((n) => names.has(lower(n))),
        `${font.family}: local() names ${font.local.join(', ')} match none of its faces (${[...names].join(', ')})${unreadable}`,
      ).toBe(true);
    }
    console.info(`font probes checked against installed fonts: ${checked.join(', ') || 'none'}`);
    // Faces whose names contain the family's (variable faces are skipped above): they show why an
    // expected family was not checked.
    const squash = (s: string) => lower(s).replace(/[^a-z0-9]/g, '');
    const similar = (family: string) => {
      const faces = scan.faces
        .filter((f) => [...f.families, ...f.names].some((n) => squash(n).includes(squash(family))))
        .map((f) => `${f.families.join('/')}${f.variable ? ' (variable)' : ''} in ${f.file}`);
      return faces.length > 0 ? `; faces with that name: ${[...new Set(faces)].join(', ')}` : '';
    };
    for (const family of expected) {
      expect(
        fonts.some((f) => lower(f.family) === lower(family)),
        `${family} is not a probed family`,
      ).toBe(true);
      expect(
        checked.some((c) => lower(c) === lower(family)),
        `${family} was expected on this machine but not found${similar(family)}${unreadable}`,
      ).toBe(true);
    }
  });
});
