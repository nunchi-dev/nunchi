import { describe, expect, it } from 'vitest';
import { CATALOG_V1 } from '../src/catalog-v1.js';
import {
  CONTROL_BACKGROUND,
  CONTROL_FONT,
  catalogDocument,
  cssString,
  generate,
  intervals,
} from '../src/generate.js';
import type { ProbeCatalog } from '../src/types.js';

const small: ProbeCatalog = {
  name: 'test',
  version: 1,
  groups: [
    {
      kind: 'control',
      controls: [
        { id: CONTROL_BACKGROUND, mechanism: 'background' },
        { id: CONTROL_FONT, mechanism: 'font' },
      ],
    },
    {
      kind: 'media',
      group: 'canary',
      role: 'canary',
      conditions: [['never', '(min-width: 1000000px)']],
    },
    {
      kind: 'supports',
      group: 'supports',
      conditions: [['has', 'selector(:has(a))']],
    },
    {
      kind: 'font-local',
      group: 'font',
      fonts: [{ suffix: 'quoted', family: 'Fancy', local: ['Fancy "Q" Font', 'Fancy-Q'] }],
    },
    {
      kind: 'image-set',
      group: 'res',
      mode: 'choice',
      candidates: [
        ['1x', '1x'],
        ['2x', '2x'],
      ],
    },
    {
      kind: 'container',
      group: 'button',
      wrap: '<button type="button" tabindex="-1">Probe</button>',
      style: 'width:100%',
      bounds: [40, 50],
    },
  ],
};

describe('generate', () => {
  it('allocates sequential bits with one load URL each', () => {
    const { stylesheet, html, bits } = generate(small);
    expect(bits.map((b) => b.bit)).toEqual([...bits.keys()]);
    expect(bits.map((b) => b.id)).toEqual([
      'control.background',
      'control.font',
      'canary.never',
      'supports.has',
      'font.quoted',
      'res.1x',
      'res.2x',
      'button.lt-40',
      'button.40-50',
      'button.ge-50',
    ]);
    for (const b of bits) {
      expect(stylesheet.split(`url(h/${b.bit})`)).toHaveLength(2);
    }
    expect(html.startsWith('<div class="ncp" aria-hidden="true"><div class="ncpi">')).toBe(true);
    expect(html.endsWith('</div></div>')).toBe(true);
  });

  it('writes each mechanism', () => {
    const { stylesheet, html } = generate(small);
    expect(stylesheet).toContain('#ncp0{background-image:url(h/0)}');
    expect(stylesheet).toContain(
      '@font-face{font-family:ncf1;src:url(h/1)}#ncp1{font-family:ncf1}',
    );
    expect(stylesheet).toContain('@media (min-width: 1000000px){#ncp2{background-image:url(h/2)}}');
    expect(stylesheet).toContain('@supports selector(:has(a)){#ncp3{background-image:url(h/3)}}');
    expect(stylesheet).toContain('src:local("Fancy \\"Q\\" Font"),local("Fancy-Q"),url(h/4)');
    expect(stylesheet).toContain('#ncp5{background-image:image-set(url(h/5) 1x,url(h/6) 2x)}');
    expect(stylesheet).toContain('.ncm0{container:ncm0/inline-size;width:100%}');
    expect(stylesheet).toContain(
      '@container ncm0 (40px <= width < 50px){#ncp8{background-image:url(h/8)}}',
    );
    expect(stylesheet).toContain('.ncm0w{display:inline-block}');
    expect(html).toContain(
      '<div class="ncm0w"><button type="button" tabindex="-1">Probe</button><div class="ncm0"><i id="ncp7"></i><i id="ncp8"></i><i id="ncp9"></i></div></div>',
    );
    expect(html).toContain('<i id="ncp4">a</i>');
  });

  it('marks fallback-chain bits as loading when the condition is false', () => {
    const font = generate(small).bits.find((b) => b.kind === 'font-local');
    expect(font).toMatchObject({
      onLoad: false,
      control: CONTROL_FONT,
      condition: 'local("Fancy \\"Q\\" Font"),local("Fancy-Q")',
    });
    const none: ProbeCatalog = {
      name: 'none',
      version: 1,
      groups: [
        { kind: 'font-local', group: 'f', fonts: [{ suffix: 'x', family: 'X', local: [] }] },
      ],
    };
    expect(() => generate(none)).toThrow(/no local\(\) names/);
  });

  // Review round 1, css-probes-2: a 4000px box must not reach the host page's scrollable
  // overflow. The root is a 1px box that clips; the 4000px body is inside it.
  it('keeps the markup inside a 1px clipping root', () => {
    const { stylesheet } = generate(small);
    expect(stylesheet).toContain(
      '.ncp{position:absolute;top:0;left:0;width:1px;height:1px;overflow:hidden;opacity:0;' +
        'pointer-events:none}.ncpi{width:4000px}',
    );
  });

  it('uses an absolute base for inline styles', () => {
    const { stylesheet } = generate(small, { base: 'https://probe.example/cp/tok/1/' });
    expect(stylesheet).toContain('url(https://probe.example/cp/tok/1/h/0)');
    expect(stylesheet).not.toContain('url(h/');
  });

  it('builds half-open intervals', () => {
    expect(intervals([1, 2])).toEqual([
      ['lt-1', '(width < 1px)'],
      ['1-2', '(1px <= width < 2px)'],
      ['ge-2', '(width >= 2px)'],
    ]);
    expect(intervals([])).toEqual([]);
    expect(cssString('a\\b"c')).toBe('"a\\\\b\\"c"');
  });
});

describe('catalog v1', () => {
  const doc = catalogDocument(CATALOG_V1);

  it('has unique ids, controls, canaries and well-formed conditions', () => {
    const ids = doc.bits.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(doc.bits.filter((b) => b.role === 'control').map((b) => b.id)).toEqual([
      CONTROL_BACKGROUND,
      CONTROL_FONT,
    ]);
    expect(doc.bits.filter((b) => b.role === 'canary')).toHaveLength(3);
    for (const b of doc.bits) {
      expect(ids, b.id).toContain(b.control);
      expect(b.condition, b.id).not.toMatch(/[\n{};]/);
      let depth = 0;
      for (const c of b.condition) {
        depth += c === '(' ? 1 : c === ')' ? -1 : 0;
        expect(depth, b.id).toBeGreaterThanOrEqual(0);
      }
      expect(depth, b.id).toBe(0);
    }
  });

  it('references every bit exactly once and every element it styles', () => {
    for (const b of doc.bits) {
      expect(doc.stylesheet.split(`url(h/${b.bit})`), b.id).toHaveLength(2);
    }
    for (const [, el] of doc.stylesheet.matchAll(/#(ncp\d+)\{/g)) {
      expect(doc.html, el).toContain(`id="${el}"`);
    }
    for (const [, box] of doc.stylesheet.matchAll(/@container (ncm\d+) /g)) {
      expect(doc.html, box).toContain(`class="${box}"`);
    }
    expect(doc.stylesheet).not.toMatch(/url\((?!h\/\d+\))/);
  });

  it('keeps braces balanced in the stylesheet', () => {
    let depth = 0;
    for (const c of doc.stylesheet) {
      if (c === '{') depth++;
      if (c === '}') depth--;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
  });
});
