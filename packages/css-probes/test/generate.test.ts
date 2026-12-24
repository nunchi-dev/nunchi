import { describe, expect, it } from 'vitest';
import { CATALOG_V1 } from '../src/catalog-v1.js';
import { CATALOG_V2 } from '../src/catalog-v2.js';
import {
  CONTROL_BACKGROUND,
  CONTROL_FONT,
  CONTROL_FRAME,
  catalogDocument,
  cssString,
  embedMarkup,
  escapeAttribute,
  generate,
  important,
  intervals,
  STYLESHEET_URL_TOKEN,
} from '../src/generate.js';
import type { ProbeCatalog } from '../src/types.js';

const unescapeHtml = (s: string) =>
  s
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');

/** The document of the probe frame, unescaped from its srcdoc attribute. */
function frameDocument(html: string): string {
  const m = /<iframe tabindex="-1" aria-hidden="true" srcdoc="([^"]*)"><\/iframe>/.exec(html);
  if (!m?.[1]) throw new Error('no probe frame');
  return unescapeHtml(m[1]);
}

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
    expect(
      html.startsWith('<div class="ncp" lang="en" aria-hidden="true"><div class="ncpi">'),
    ).toBe(true);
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
    expect(stylesheet).toContain(
      '.ncm0{container:ncm0/inline-size!important;width:100%!important}',
    );
    expect(stylesheet).toContain(
      '@container ncm0 (40px <= width < 50px){#ncp8{background-image:url(h/8)}}',
    );
    expect(stylesheet).toContain('.ncm0w{display:inline-block!important}');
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
    const root = /(?:^|\})\.ncp\{([^}]*)\}/.exec(stylesheet)?.[1] ?? '';
    for (const d of [
      'position:absolute',
      'width:1px',
      'height:1px',
      'overflow:hidden',
      'opacity:0',
      'pointer-events:none',
    ]) {
      expect(root).toContain(`${d}!important`);
    }
    expect(stylesheet).toContain('.ncpi{width:4000px!important;height:auto!important}');
  });

  // Review round 2, css-probes-r2-1: generic families resolve by content language, so the root
  // must not inherit the host page's lang. Round 3, css-probes-r3-1: and it must name a language,
  // because Firefox resolves an empty one through the OS locale's fonts and settles them late.
  it('pins the probe language, so ch and lh readings ignore the host page lang', () => {
    const { html } = generate(CATALOG_V1);
    expect(html).toMatch(/^<div class="ncp" lang="en" aria-hidden="true"><div class="ncpi">/);
    expect(html.replace(/<iframe [^>]*><\/iframe>/, '').match(/ lang=/g)).toHaveLength(1);
    // The probe frame is a document of its own: its root carries the same language.
    const frame = frameDocument(html);
    expect(frame).toContain('<div class="ncp" lang="en" aria-hidden="true"><div class="ncpi">');
    expect(frame.match(/ lang=/g)).toHaveLength(1);
  });

  // Review round 3, css-probes-3: a host's global ::-webkit-scrollbar rule moved the scrollbar
  // reading in Chromium and WebKit. The measurement sits in a srcdoc frame, which host rules do
  // not reach; the frame links the stylesheet through a token that the embedding page replaces.
  it('measures the scrollbar in a frame that links the stylesheet through the token', () => {
    const { html, bits } = generate(CATALOG_V1);
    expect(html.match(/<iframe /g)).toHaveLength(1);
    const frame = frameDocument(html);
    expect(
      frame.startsWith(`<!doctype html><link rel="stylesheet" href="${STYLESHEET_URL_TOKEN}">`),
    ).toBe(true);
    const inFrame = bits.filter((b) => b.group === 'measure.scrollbar' || b.id === CONTROL_FRAME);
    expect(inFrame).toHaveLength(10);
    for (const b of bits) {
      const id = `id="ncp${b.bit}"`;
      expect(frame.includes(id), b.id).toBe(inFrame.includes(b));
      if (inFrame.includes(b)) expect(html.includes(id), b.id).toBe(false);
    }
    for (const b of inFrame) expect(b.control, b.id).toBe(CONTROL_FRAME);
    // The frame control comes last, so the bits before it kept their numbers.
    expect(bits.at(-1)?.id).toBe(CONTROL_FRAME);
    expect(bits.find((b) => b.id === 'measure.scrollbar.84-86')?.bit).toBe(195);
  });

  // Review round 4, css-probes-r4-1: a replacement string would expand $$, $&, $` and $' in the
  // URL (escaped, ' is &#39;, so $' turns into $&) instead of embedding them as they are.
  it.each([
    `/cp/a1-b2/1/s.css?x=1&y="2"<'>`,
    '/cp/a1-b2/1/s.css?p=$$',
    '/cp/a1-b2/1/s.css?p=$&',
    '/cp/a1-b2/1/s.css?p=$`',
    "/cp/a1-b2/1/s.css?p=$'",
  ])('embeds the stylesheet URL %s escaped twice, once for the link and once for srcdoc', (url) => {
    const html = embedMarkup(generate(CATALOG_V1).html, url);
    expect(html).not.toContain(STYLESHEET_URL_TOKEN);
    const href = /<link rel="stylesheet" href="([^"]*)">/.exec(frameDocument(html))?.[1];
    expect(href === undefined ? undefined : unescapeHtml(href)).toBe(url);
  });

  it('escapes attribute values', () => {
    expect(escapeAttribute(`a&"'<>`)).toBe('a&amp;&quot;&#39;&lt;&gt;');
  });

  it('requires the frame control for measurements in the frame, and only it in the frame', () => {
    const framed: ProbeCatalog = {
      name: 'test',
      version: 1,
      groups: [
        { kind: 'container', group: 'measure.x', style: 'width:1px', bounds: [1], frame: true },
      ],
    };
    expect(() => generate(framed)).toThrow(/control\.frame/);
    const misplaced: ProbeCatalog = {
      name: 'test',
      version: 1,
      groups: [
        { kind: 'control', controls: [{ id: 'control.x', mechanism: 'background', frame: true }] },
      ],
    };
    expect(() => generate(misplaced)).toThrow(/control\.frame/);
  });

  // Review round 1, css-probes-3: host rules must not change what the probes measure.
  it('isolates the measured controls and boxes from host rules', () => {
    const { stylesheet } = generate(small);
    expect(stylesheet).toContain(
      '.ncp button:not(#ncp),.ncp input:not(#ncp),.ncp button:not(#ncp)::before,' +
        '.ncp button:not(#ncp)::after{all:revert!important}',
    );
    expect(stylesheet).toContain(
      '.ncp input:not(#ncp)::file-selector-button{all:revert!important}',
    );
    expect(stylesheet).toMatch(
      /\.ncp:not\(#ncp\),\.ncp div:not\(#ncp\),\.ncp i:not\(#ncp\)\{[^}]*max-width:none!important[^}]*scrollbar-width:auto!important/,
    );
    // Every declaration outside @font-face and the bit rules is !important.
    const plain = stylesheet
      .replace(/@font-face\{[^}]*\}/g, '')
      .replace(/#ncp\d+\{[^}]*\}/g, '')
      .replace(/@(media|supports|container)[^{]*\{\}/g, '');
    for (const [, decls] of plain.matchAll(/\{([^{}]*)\}/g)) {
      for (const d of (decls ?? '').split(';')) expect(d).toMatch(/!important$/);
    }
  });

  it('marks declarations important once', () => {
    expect(important('width:1px; width:100lh ;font:16px serif;')).toBe(
      'width:1px!important;width:100lh!important;font:16px serif!important',
    );
    expect(important('display:block !important')).toBe('display:block !important');
    expect(() => important('a{b}')).toThrow();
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

  // decode() reports a probe measurement with two loaded intervals as unstable, which only means
  // something when the measurement is one-hot (review round 3, css-probes-r3-1).
  it('builds probe measurements from intervals only', () => {
    const measure = (group: object) =>
      generate({ name: 't', version: 1, groups: [small.groups[0], group] } as ProbeCatalog);
    const conditions = [['a', '(width > 1px)']];
    expect(() => measure({ kind: 'container', group: 'm', style: '', conditions })).toThrow(
      /needs bounds/,
    );
    expect(() => measure({ kind: 'container', group: 'm', style: '' })).toThrow(/needs bounds/);
    expect(() =>
      measure({ kind: 'container', group: 'c', role: 'canary', style: '', conditions }),
    ).not.toThrow();
  });

  it('lays repeated boxes side by side before the container they size', () => {
    const measure = (count: number) =>
      generate({
        name: 't',
        version: 1,
        groups: [
          small.groups[0],
          {
            kind: 'container',
            group: 'm',
            repeat: { count, style: 'width:calc(1px / 3)' },
            style: 'width:100%',
            bounds: [1],
          },
        ],
      } as ProbeCatalog);
    const out = measure(3);
    const box = /class="(ncm\d+)"/.exec(out.html)?.[1];
    expect(out.html).toContain(
      `<div class="${box}w"><div class="${box}r"><i></i><i></i><i></i></div><div class="${box}">`,
    );
    expect(out.stylesheet).toContain(
      `.ncp .${box}r:not(#ncp){display:flex!important;width:max-content!important`,
    );
    expect(out.stylesheet).toContain('width:calc(1px / 3)!important');
    expect(() => measure(0)).toThrow(/repeat count 0/);
    expect(() => measure(1001)).toThrow(/repeat count 1001/);
  });
});

for (const [name, catalog] of [
  ['catalog v1', CATALOG_V1],
  ['catalog v2', CATALOG_V2],
] as const)
  describe(name, () => {
    const doc = catalogDocument(catalog);

    it('has unique ids, controls, canaries and well-formed conditions', () => {
      const ids = doc.bits.map((b) => b.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(doc.bits.filter((b) => b.role === 'control').map((b) => b.id)).toEqual([
        CONTROL_BACKGROUND,
        CONTROL_FONT,
        CONTROL_FRAME,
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
      // The page's markup and the probe frame's document.
      const markup = doc.html + frameDocument(doc.html);
      for (const [, el] of doc.stylesheet.matchAll(/#(ncp\d+)\{/g)) {
        expect(markup, el).toContain(`id="${el}"`);
      }
      for (const [, box] of doc.stylesheet.matchAll(/@container (ncm\d+) /g)) {
        expect(markup, box).toContain(`class="${box}"`);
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
