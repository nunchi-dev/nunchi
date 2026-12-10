import { describe, expect, it } from 'vitest';
import { CATALOG_V1 } from '../src/catalog-v1.js';
import type { FontProbe } from '../src/types.js';
import { checkFamily, type InstalledFace, scanFonts } from './fontnames.js';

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

  // Opening every installed font took a Windows CI runner 18 s once; the default limit is 5 s.
  it('match a face of every installed family', () => {
    const scan = scanFonts();
    const unreadable =
      scan.unreadable.length > 0 ? `; unreadable: ${scan.unreadable.join(', ')}` : '';
    const checked: string[] = [];
    const variableOnly: string[] = [];
    for (const font of fonts) {
      const r = checkFamily(font, scan.faces);
      if (r.status === 'missing') continue;
      if (r.status === 'variable-only') {
        variableOnly.push(font.family);
        continue;
      }
      checked.push(font.family);
      const names = r.status === 'match' ? '' : ` (${r.names.join(', ')})`;
      const what =
        r.status === 'variable-mismatch'
          ? "none of its variable fonts' own full or PostScript names"
          : 'none of its faces';
      expect(
        r.status,
        `${font.family}: local() names ${font.local.join(', ')} match ${what}${names}${unreadable}`,
      ).toBe('match');
    }
    console.info(`font probes checked against installed fonts: ${checked.join(', ') || 'none'}`);
    if (variableOnly.length > 0) {
      console.info(`variable only, left to the browser check: ${variableOnly.join(', ')}`);
    }
    // Faces whose names contain the family's: they show why an expected family was not found.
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
      // A family installed only as variable fonts counts: it is reported above, and the browser
      // check requires it as installed.
      expect(
        [...checked, ...variableOnly].some((c) => lower(c) === lower(family)),
        `${family} was expected on this machine but not found${similar(family)}${unreadable}`,
      ).toBe(true);
    }
  }, 120_000);
});

// Review round 2, css-probes-1: macOS 15 installs PingFang SC only as a variable font. Name tables
// cannot check the names of its instances (they come from STAT), so such a family is reported and
// left to the browser check instead of failing as missing. Round 3: the font's own names can be
// checked, and a probe must list one of them, because Firefox matches them once the family is used.
describe('checkFamily', () => {
  const face = (
    families: string[],
    names: string[],
    variable = false,
    tableNames = names,
  ): InstalledFace => ({ file: 'test.ttf', families, names, tableNames, variable });
  const yuGothic = { family: 'Yu Gothic', local: ['Yu Gothic Regular', 'YuGothic-Regular'] };
  const pingFang = { family: 'PingFang SC', local: ['PingFang SC Regular', 'PingFangSC-Regular'] };

  it('matches a static face by its full or PostScript name, ignoring case', () => {
    const faces = [face(['Yu Gothic'], ['Yu Gothic Regular', 'YuGothic-Regular'])];
    expect(checkFamily(yuGothic, faces)).toEqual({ status: 'match' });
    expect(checkFamily(yuGothic, [face(['yu gothic'], ['YUGOTHIC-REGULAR'])])).toEqual({
      status: 'match',
    });
  });

  it('reports static faces that none of the local() names match', () => {
    const faces = [face(['Yu Gothic'], ['Yu Gothic Regular', 'YuGothic-Regular'])];
    expect(checkFamily({ family: 'Yu Gothic', local: ['Yu Gothic'] }, faces)).toEqual({
      status: 'mismatch',
      names: ['yu gothic regular', 'yugothic-regular'],
    });
  });

  it('leaves a family installed only as variable fonts to the browser check', () => {
    const variable = face(['蘋方-簡', 'PingFang SC', '苹方-简'], ['PingFang SC Regular'], true);
    expect(checkFamily(pingFang, [variable])).toEqual({ status: 'variable-only' });
    // A static face of the family still decides.
    const fixed = face(['PingFang SC'], ['PingFangSC-Regular']);
    expect(checkFamily(pingFang, [variable, fixed])).toEqual({ status: 'match' });
  });

  it("requires a variable font's own full or PostScript name", () => {
    // Windows 11 SegUIVar.ttf: name IDs 4 and 6, and DirectWrite's name of the default instance.
    const segoe = face(
      ['Segoe UI Variable'],
      ['Segoe UI Variable', 'SegoeUIVariable', 'Segoe UI Variable Regular'],
      true,
      ['Segoe UI Variable', 'SegoeUIVariable'],
    );
    const instanceOnly = { family: 'Segoe UI Variable', local: ['Segoe UI Variable Text'] };
    expect(checkFamily(instanceOnly, [segoe])).toEqual({
      status: 'variable-mismatch',
      names: ['segoe ui variable', 'segoeuivariable'],
    });
    const both = { ...instanceOnly, local: ['Segoe UI Variable Text', 'SegoeUIVariable'] };
    expect(checkFamily(both, [segoe])).toEqual({ status: 'variable-only' });
  });

  it('reports a family without faces as missing', () => {
    expect(checkFamily(pingFang, [])).toEqual({ status: 'missing' });
    // The hidden UI variant (".PingFang SC") is another family.
    const hidden = face(['.PingFang SC'], ['.PingFangSC-Regular'], true);
    expect(checkFamily(pingFang, [hidden])).toEqual({ status: 'missing' });
  });
});
