import { describe, expect, it } from 'vitest';
import { layoutDefaultsCollector } from '../../../src/collectors/css/layout-defaults.js';
import { MEDIA_QUERIES, mediaQueriesCollector } from '../../../src/collectors/css/media-queries.js';
import { supportsCollector } from '../../../src/collectors/css/supports.js';
import { systemColorsCollector } from '../../../src/collectors/css/system-colors.js';
import { systemFontsCollector } from '../../../src/collectors/css/system-fonts.js';
import { runCollectors } from '../../../src/core/runner.js';
import type { Collector } from '../../../src/core/types.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

/** matchMedia over a fixed environment: unknown features serialise to "not all". */
function matchMedia(env: Record<string, string | number>) {
  return (query: string) => {
    const match = /^\((min-|max-)?([a-z-]+): ([^)]+)\)$/.exec(query);
    if (!match) return { media: 'not all', matches: false };
    const [, prefix, feature, value] = match as unknown as [
      string,
      string | undefined,
      string,
      string,
    ];
    if (!(feature in env)) return { media: 'not all', matches: false };
    const actual = env[feature];
    let matches = String(actual) === value;
    if (prefix === 'min-') matches = Number(actual) >= Number.parseFloat(value);
    if (prefix === 'max-') matches = Number(actual) <= Number.parseFloat(value);
    return { media: query, matches };
  };
}

describe('css.media-queries', () => {
  it('maps every query of params.queries to matches, adapter queries first', async () => {
    const raw = await mediaQueriesCollector.collect(
      fakeContext({
        matchMedia: matchMedia({
          'prefers-color-scheme': 'dark',
          pointer: 'fine',
          'any-pointer': 'fine',
          color: 8,
          resolution: 1.25,
        }),
      }),
    );
    const queries = mediaQueriesCollector.params?.queries as string[];
    expect(queries).toBe(MEDIA_QUERIES);
    expect(new Set(queries).size).toBe(queries.length);
    expect(queries.slice(0, 3)).toEqual([
      '(color-gamut: rec2020)',
      '(color-gamut: p3)',
      '(color-gamut: srgb)',
    ]);
    expect(queries.indexOf('(min-monochrome: 0)')).toBe(38);
    expect(Object.keys(raw.matches)).toEqual(queries);
    expect(raw.matches).toMatchObject({
      '(prefers-color-scheme: dark)': true,
      '(prefers-color-scheme: light)': false,
      '(pointer: fine)': true,
      '(pointer: none)': false,
      '(min-monochrome: 0)': false,
    });
    expect(Object.values(raw.matches).filter(Boolean)).toHaveLength(3);
    expect(raw.unparsed).toContain('(prefers-reduced-data: no-preference)');
    expect(raw.unparsed).not.toContain('(pointer: none)');
    expect(raw.colorBits).toBe(8);
    expect(raw.monochrome).toBeNull();
    expect(raw.resolutionDppx).toBe(1.25);
  });

  it('searches the monochrome depth as FingerprintJS does', async () => {
    const depth = async (monochrome: number) =>
      (
        await mediaQueriesCollector.collect(
          fakeContext({ matchMedia: matchMedia({ monochrome, color: 0 }) }),
        )
      ).monochrome;
    expect(await depth(0)).toBe(0);
    expect(await depth(8)).toBe(8);
    expect(await depth(200)).toBe(101);
  });

  it('records null for a query whose evaluation throws', async () => {
    const inner = matchMedia({ pointer: 'fine' });
    const raw = await mediaQueriesCollector.collect(
      fakeContext({
        matchMedia: (query: string) => {
          if (query === '(hover: hover)') throw new TypeError('boom');
          return inner(query);
        },
      }),
    );
    expect(raw.matches['(hover: hover)']).toBeNull();
    expect(raw.matches['(pointer: fine)']).toBe(true);
  });

  it('is unsupported without matchMedia', () => {
    expect(mediaQueriesCollector.supports?.(fakeEnvironment({}))).toBe(false);
  });
});

describe('css.supports', () => {
  it('keeps the conditions the engine accepts and survives throwing probes', async () => {
    const raw = await supportsCollector.collect(
      fakeContext({
        CSS: {
          supports(condition: string) {
            if (condition.startsWith('at-rule')) throw new SyntaxError('unknown function');
            return condition.startsWith('selector(') || condition === 'text-wrap: balance';
          },
        },
      }),
    );
    expect(raw.supported).toContain('selector(:has(a))');
    expect(raw.supported).toContain('text-wrap: balance');
    expect(raw.supported).not.toContain('at-rule(@scope)');
    expect(raw.supported).not.toContain('text-wrap: pretty');
  });
});

interface FakeShadowRoot {
  readonly mode: string;
  readonly host: FakeElement;
  readonly childNodes: FakeElement[];
  appendChild(child: FakeElement): FakeElement;
}

/** The part of an element the probe collectors use, plus its attached shadow root. */
interface FakeElement {
  readonly tagName: string;
  readonly attributes: Record<string, string>;
  readonly style: Record<string, string>;
  readonly childNodes: FakeElement[];
  parentNode: FakeElement | FakeShadowRoot | null;
  /** Where the element was last appended, also after it was removed again. */
  appendedTo: FakeElement | FakeShadowRoot | null;
  /** Kept for inspection; a closed root is not reachable this way in browsers. */
  shadow: FakeShadowRoot | null;
  textContent: string;
  setAttribute(name: string, value: string): void;
  appendChild(child: FakeElement): FakeElement;
  remove(): void;
  getBoundingClientRect(): { width: number; height: number };
  attachShadow?(init: { mode: string }): FakeShadowRoot;
}

interface FakeDomOptions {
  /** An engine without shadow DOM: elements have no attachShadow. */
  readonly noShadowDom?: boolean;
  /** attachShadow throws, as for an element that cannot host a shadow root. */
  readonly attachFails?: boolean;
  /** The nth append to a shadow root throws. */
  readonly failingAppend?: number;
  /** Zoom or a transform on the root element: every measured box is scaled by it. */
  readonly scale?: { readonly x: number; readonly y: number };
  /** Font families of the page's faces, as document.fonts gives them; `null`: it cannot be read. */
  readonly faces?: readonly string[] | null;
  /** What the reference box (the probe with an inline width and height) measures instead. */
  readonly referenceBox?: { readonly width: number; readonly height: number };
}

/**
 * A window with a minimal DOM. Detached elements measure 0×0 as in browsers, so a non-zero size
 * shows that the probe was in the document when it was measured.
 */
function fakeWindow(options: FakeDomOptions = {}) {
  const created: FakeElement[] = [];
  const bodyAppends: FakeElement[] = [];
  const rootAppends: FakeElement[] = [];
  let shadowAppends = 0;
  const append = (parent: FakeElement | FakeShadowRoot, child: FakeElement) => {
    child.remove();
    parent.childNodes.push(child);
    child.parentNode = parent;
    child.appendedTo = parent;
    return child;
  };
  // A box with an inline width and height measures that size (or options.referenceBox); any other
  // probe 100×20.
  const size = (node: FakeElement) => {
    const width = /width:(\d+)px/.exec(node.style.cssText ?? '');
    const height = /height:(\d+)px/.exec(node.style.cssText ?? '');
    if (width && height && options.referenceBox) return { ...options.referenceBox };
    const scale = options.scale ?? { x: 1, y: 1 };
    return {
      width: (width ? Number(width[1]) : 100) * scale.x,
      height: (height ? Number(height[1]) : 20) * scale.y,
    };
  };
  const connected = (node: FakeElement): boolean => {
    let current: FakeElement | FakeShadowRoot | null = node;
    while (current !== null) {
      if (current === documentElement) return true;
      current = 'host' in current ? current.host : current.parentNode;
    }
    return false;
  };
  const element = (tagName: string): FakeElement => {
    const node: FakeElement = {
      tagName: tagName.toUpperCase(),
      attributes: {},
      style: {},
      childNodes: [],
      parentNode: null,
      appendedTo: null,
      shadow: null,
      textContent: '',
      setAttribute(name, value) {
        node.attributes[name] = value;
      },
      appendChild: (child) => append(node, child),
      remove() {
        const siblings = node.parentNode?.childNodes;
        siblings?.splice(siblings.indexOf(node), 1);
        node.parentNode = null;
      },
      getBoundingClientRect: () => (connected(node) ? size(node) : { width: 0, height: 0 }),
    };
    if (options.noShadowDom) return node;
    node.attachShadow = ({ mode }) => {
      if (options.attachFails)
        throw new DOMException('cannot host a shadow root', 'NotSupportedError');
      const root: FakeShadowRoot = {
        mode,
        host: node,
        childNodes: [],
        appendChild(child) {
          shadowAppends += 1;
          if (shadowAppends === options.failingAppend) throw new Error('append failed');
          return append(root, child);
        },
      };
      node.shadow = root;
      return root;
    };
    return node;
  };
  const documentElement = element('html');
  const body = documentElement.appendChild(element('body'));
  body.appendChild = (child) => {
    bodyAppends.push(child);
    return append(body, child);
  };
  documentElement.appendChild = (child) => {
    rootAppends.push(child);
    return append(documentElement, child);
  };
  const { faces = [] } = options;
  const document = {
    documentElement,
    body,
    fonts: faces && {
      forEach: (each: (face: { family: string }) => void) =>
        faces.map((family) => ({ family })).forEach(each),
    },
    createElement(tagName: string) {
      const node = element(tagName);
      created.push(node);
      return node;
    },
  };
  // Computed values follow the probe's inline style, so the raw shows which probe was read.
  const getComputedStyle = (node: FakeElement) => ({
    fontSize: node.style.fontFamily === 'monospace' ? '13px' : '16px',
    fontFamily: 'serif',
    // Two properties of the engine, then a page variable and a property the page registered.
    length: COMPUTED_NAMES.length,
    item: (index: number) => COMPUTED_NAMES[index] ?? '',
    color: `${node.style.colorScheme} ${node.style.color}`,
    getPropertyValue: (property: string) => `${property} of ${node.style.font}`,
  });
  // A top-level window: `top` and `parent` are the window itself.
  const global: Record<string, unknown> = { document, getComputedStyle, devicePixelRatio: 1.75 };
  global.top = global;
  global.parent = global;
  return {
    global,
    documentElement,
    body,
    bodyAppends,
    rootAppends,
    created,
  };
}

const COMPUTED_NAMES = ['color', 'font-size', '--page', '--registered'];

const PROBE_COLLECTORS = [systemColorsCollector, systemFontsCollector, layoutDefaultsCollector];

describe('DOM-based CSS collectors', () => {
  it('are unsupported without a document (workers, tests without DOM)', () => {
    const env = fakeEnvironment({});
    for (const collector of PROBE_COLLECTORS) {
      expect(collector.supports?.(env), collector.id).toBe(false);
    }
  });

  it('are skipped as unsupported without shadow DOM instead of probing in the page', async () => {
    const dom = fakeWindow({ noShadowDom: true });
    const report = await runCollectors(PROBE_COLLECTORS, {
      env: fakeEnvironment(dom.global),
      context: 'window',
      consentTier: 'T1',
    });
    expect(report.results).toEqual([]);
    expect(report.skipped).toEqual(
      PROBE_COLLECTORS.map((collector) => ({ id: collector.id, reason: 'unsupported' })),
    );
    expect(dom.created).toEqual([]);
  });

  it('build every probe in a closed shadow root of an all: initial host, then remove it', async () => {
    for (const collector of PROBE_COLLECTORS) {
      const dom = fakeWindow();
      expect(collector.supports?.(fakeEnvironment(dom.global)), collector.id).toBe(true);
      await collector.collect(fakeContext(dom.global));
      const [host, ...probes] = dom.created;
      // Review finding sdk-env-css-r3-2: under the root element, out of reach of body's zoom and
      // transforms.
      expect(dom.rootAppends, collector.id).toEqual([host]);
      expect(dom.bodyAppends, collector.id).toEqual([]);
      expect(host?.shadow?.mode, collector.id).toBe('closed');
      expect(host?.style.cssText, collector.id).toMatch(/^all:initial!important;/);
      // Review finding sdk-env-css-r3-1: WebKit needs the keyword after the reset.
      expect(host?.style.cssText, collector.id).toMatch(
        /^all:initial!important;font-size:medium!important;/,
      );
      // Review finding sdk-env-css-r2-2: the probes do not take the page's language.
      expect(host?.attributes.lang, collector.id).toBe('en');
      expect(probes.length, collector.id).toBeGreaterThan(0);
      for (const probe of probes) expect(probe.appendedTo, collector.id).toBe(host?.shadow);
      expect(dom.documentElement.childNodes, collector.id).toEqual([dom.body]);
    }
  });

  it('remove the host when probing fails, and insert none when attachShadow throws', async () => {
    for (const collector of PROBE_COLLECTORS) {
      const dom = fakeWindow({ failingAppend: 2 });
      await expect(collector.collect(fakeContext(dom.global)), collector.id).rejects.toThrow(
        'append failed',
      );
      expect(dom.rootAppends, collector.id).toHaveLength(1);
      expect(dom.documentElement.childNodes, collector.id).toEqual([dom.body]);
      const unsupported = fakeWindow({ attachFails: true });
      await expect(
        collector.collect(fakeContext(unsupported.global)),
        collector.id,
      ).rejects.toThrow('cannot host a shadow root');
      expect(unsupported.rootAppends, collector.id).toEqual([]);
    }
  });

  it('read the defaults from a plain div and a monospace span, not from <code>', async () => {
    const dom = fakeWindow();
    const raw = await layoutDefaultsCollector.collect(fakeContext(dom.global));
    const controls = layoutDefaultsCollector.params?.controls as string[];
    expect(raw).toEqual({
      defaultFontSize: '16px',
      defaultFontFamily: 'serif',
      defaultMonospaceFontSize: '13px',
      normalLineHeight: 20,
      // Review finding sdk-env-css-r2-1: the page's custom properties are not the engine's.
      computedStyleLength: 2,
      controls: controls.map((control) => ({ control, width: 100, height: 20 })),
      probeBox: { width: 1000, height: 100 },
      devicePixelRatio: 1.75,
      framed: false,
      skippedFonts: [],
    });
    // The host, the reference box, then the plain div, the monospace span and the line.
    const tags = dom.created.map((element) => element.tagName);
    expect(tags.slice(0, 5)).toEqual(['DIV', 'DIV', 'DIV', 'SPAN', 'DIV']);
    expect(tags).not.toContain('CODE');
    expect(dom.created[1]?.parentNode, 'the reference box is removed').toBeNull();
    expect(dom.created[3]?.style.fontFamily).toBe('monospace');
  });

  it('record the reference box as zoom or a transform on the root element lays it out', async () => {
    // Review finding sdk-env-css-r3-2: the geometry is comparable only in an unscaled box.
    const zoomed = fakeWindow({ scale: { x: 1.5, y: 1.5 } });
    const layout = await layoutDefaultsCollector.collect(fakeContext(zoomed.global));
    expect(layout.probeBox).toEqual({ width: 1500, height: 150 });
    expect(layout.normalLineHeight).toBe(30);
    // A quarter turn swaps width and height; a square box would not show it.
    const turned = fakeWindow({ scale: { x: 0.5, y: 2 } });
    const fonts = await systemFontsCollector.collect(fakeContext(turned.global));
    expect(fonts.probeBox).toEqual({ width: 500, height: 200 });
  });

  it('keep the reference box exactly as measured, however close to 1000 × 100', async () => {
    // Review finding sdk-env-css-r4-3: a 100 × 50 box measured about 100.0009 × 50.0017 under
    // html { transform: rotate(0.001deg) }, which ratios rounded to 4 decimals reported as 1 and 1.
    // The same holds for the larger box under a smaller rotation.
    for (const collector of [systemFontsCollector, layoutDefaultsCollector]) {
      const dom = fakeWindow({ referenceBox: { width: 1000.0009, height: 100.0017 } });
      const raw = (await collector.collect(fakeContext(dom.global))) as { probeBox: unknown };
      expect(raw.probeBox, collector.id).toEqual({ width: 1000.0009, height: 100.0017 });
    }
  });

  // Review finding sdk-env-css-r6-1: the gate took the ratio from env.screen of the same payload,
  // which a delta plan can leave out.
  it('record the devicePixelRatio that the gate on the reference box needs', async () => {
    for (const collector of [systemFontsCollector, layoutDefaultsCollector]) {
      const ratio = async (devicePixelRatio: unknown) => {
        const { global } = fakeWindow();
        const raw = await collector.collect(fakeContext({ ...global, devicePixelRatio }));
        return (raw as { devicePixelRatio: unknown }).devicePixelRatio;
      };
      expect(await ratio(0.8), collector.id).toBe(0.8);
      expect(await ratio(undefined), collector.id).toBeNull();
      expect(await ratio('2'), collector.id).toBeNull();
    }
  });

  it('record whether the SDK runs in a frame, as window.top says', async () => {
    // Review finding sdk-env-css-r4-2: an embedding page's zoom changes the geometry of an SDK in a
    // frame while the reference box still measures exactly.
    const embedder = { closed: false };
    const framed = async (
      collector: Collector<unknown>,
      globals: { top?: PropertyDescriptor; parent?: unknown } = {},
    ) => {
      const dom = fakeWindow();
      if (globals.top) Object.defineProperty(dom.global, 'top', globals.top);
      if (globals.parent) dom.global.parent = globals.parent;
      return ((await collector.collect(fakeContext(dom.global))) as { framed?: unknown }).framed;
    };
    const unreadable = {
      get() {
        throw new DOMException('Blocked', 'SecurityError');
      },
    };
    for (const collector of [systemFontsCollector, layoutDefaultsCollector]) {
      const id = collector.id;
      // A top-level window is its own top, also after a page script replaced window.parent, which
      // is [Replaceable] (window.top is not).
      expect(await framed(collector), id).toBe(false);
      expect(await framed(collector, { parent: embedder }), id).toBe(false);
      // In a frame, top is the embedder's top-level window (also a cross-origin one); a frame
      // removed from its embedder has none. An unreadable top counts as framed too.
      expect(await framed(collector, { top: { value: embedder } }), id).toBe(true);
      expect(await framed(collector, { top: { value: null } }), id).toBe(true);
      expect(await framed(collector, { top: unreadable }), id).toBe(true);
    }
  });

  it('do not measure probes of a font the page declares a face for', async () => {
    // Review finding sdk-env-css-r5-3: @font-face rules apply inside shadow trees too.
    const fonts = async (faces: string[] | null) =>
      systemFontsCollector.collect(fakeContext(fakeWindow({ faces }).global));
    const plain = await fonts([]);
    expect(plain.skippedFonts).toEqual([]);
    const unmeasured = { width: null, height: null };
    // Names match whatever their case, quotes and escapes; the page's other fonts stay out of it.
    const page = await fonts(['"FangSong"', "'font-family OF \\6d enu'", 'Secret Sans']);
    expect(page).toEqual({
      ...plain,
      keywords: plain.keywords.map((k) => (k.keyword === 'menu' ? { ...k, ...unmeasured } : k)),
      families: plain.families.map((f) => (f.family === 'fangsong' ? { ...f, ...unmeasured } : f)),
      skippedFonts: ['font-family of menu', 'fangsong'],
    });
    // Without a readable document.fonts every probe is measured, and the record says so.
    expect(await fonts(null)).toEqual({ ...plain, skippedFonts: null });

    const layout = async (faces: string[]) => {
      const dom = fakeWindow({ faces });
      return { dom, raw: await layoutDefaultsCollector.collect(fakeContext(dom.global)) };
    };
    const defaults = await layout(['Secret Sans']);
    expect(defaults.raw.skippedFonts).toEqual([]);
    const skipped = await layout(['Serif']);
    expect(skipped.raw).toEqual({
      ...defaults.raw,
      normalLineHeight: null,
      controls: defaults.raw.controls.map(({ control }) => ({ control, ...unmeasured })),
      skippedFonts: ['serif'],
    });
    // The lines of other probes must not take their strut from the page's font.
    const button = skipped.dom.created.find(({ tagName }) => tagName === 'BUTTON');
    const parent = button?.appendedTo as FakeElement;
    expect(parent.style.fontFamily).toBe('sans-serif');
    expect(parent.appendedTo).toBe(skipped.dom.created[0]?.shadow);
  });

  it('know the fonts that WebKit does not name', async () => {
    // WebKit falls back to its standard font, Times, and sets `math` in a math font.
    const collect = async (faces: string[]) => {
      const { global } = fakeWindow({ faces });
      global.getComputedStyle = () => ({
        fontFamily: '-webkit-standard',
        getPropertyValue: () => '',
      });
      return systemFontsCollector.collect(fakeContext(global));
    };
    const times = await collect(['Times']);
    expect(times.skippedFonts).toEqual(['-webkit-standard']);
    expect(times.families.every(({ width }) => width === null)).toBe(true);
    expect((await collect(['Latin Modern Math'])).skippedFonts).toEqual(['math']);
    expect((await collect(['Times New Roman'])).skippedFonts).toEqual([]);
  });

  it('measure fonts and system colours on their probes', async () => {
    const fonts = await systemFontsCollector.collect(fakeContext(fakeWindow().global));
    expect(fonts.keywords[0]).toEqual({
      keyword: 'caption',
      family: 'font-family of caption',
      size: 'font-size of caption',
      weight: 'font-weight of caption',
      style: 'font-style of caption',
      width: 100,
      height: 20,
    });
    const families = systemFontsCollector.params?.families as string[];
    expect(fonts.families).toEqual(families.map((family) => ({ family, width: 100, height: 20 })));
    expect(fonts.probeBox).toEqual({ width: 1000, height: 100 });
    expect(fonts.devicePixelRatio).toBe(1.75);
    expect(fonts.framed).toBe(false);
    const colors = await systemColorsCollector.collect(fakeContext(fakeWindow().global));
    expect(colors.light.Canvas).toBe('light Canvas');
    expect(colors.dark.Canvas).toBe('dark Canvas');
    expect(Object.keys(colors.dark)).toEqual(systemColorsCollector.params?.keywords);
  });

  it('probe 42 system colours in two colour schemes', () => {
    const keywords = systemColorsCollector.params?.keywords as string[];
    expect(keywords).toHaveLength(42);
    expect(new Set(keywords).size).toBe(42);
  });
});
