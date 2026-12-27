import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { iceCollector } from '../../src/collectors/network/index.js';
import { collect } from '../../src/core/client.js';
import type { ProbeParameters } from '../../src/core/payload.js';
import {
  type PlanProbeOptions,
  runPlanProbes,
  withIceServers,
} from '../../src/core/plan-probes.js';
import type { Collector } from '../../src/core/types.js';
import { fakeContext } from '../fake-env.js';

// The probes of a collection plan (docs/specs/dedup.md, "Probe parameters"), with a page made of
// plain objects. test/browser/core/probes.spec.ts runs them in browsers.

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly listeners = new Map<string, () => void>();
  readonly attributes = new Map<string, string>();
  readonly styles = new Map<string, string>();
  readonly style = {
    setProperty: (name: string, value: string, priority: string) =>
      this.styles.set(name, `${value} ${priority}`),
  };
  parentNode: FakeNode | null = null;
  src = '';
  href = '';
  rel = '';
  referrerPolicy = '';
  tabIndex = 0;
  crossOrigin: string | null = null;
  media = '';
  contentWindow: object | null = null;
  constructor(readonly tag: string) {}
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    if (name === 'src') this.src = '';
  }
  querySelectorAll(tags: string): FakeNode[] {
    return this.children.flatMap((node) => [
      ...(tags === '*' || tags.split(',').includes(node.tag) ? [node] : []),
      ...node.querySelectorAll(tags),
    ]);
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      node.parentNode = this;
      this.children.push(node);
    }
  }
  removeChild(node: FakeNode) {
    this.children.splice(this.children.indexOf(node), 1);
    node.parentNode = null;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  fire(type: string) {
    this.listeners.get(type)?.();
  }
}

/** Resource Timing as its observers see it: `end` reports a load that ended. */
function timing() {
  let callback: ((list: { getEntries(): { name: string }[] }) => void) | null = null;
  const before: { name: string }[] = [];
  return {
    PerformanceObserver: class {
      constructor(listener: NonNullable<typeof callback>) {
        callback = listener;
      }
      observe(options: { buffered?: boolean }) {
        if (options.buffered && before.length > 0) callback?.({ getEntries: () => before });
      }
      takeRecords() {
        return [];
      }
      disconnect() {
        callback = null;
      }
    },
    end: (name: string) => {
      before.push({ name });
      callback?.({ getEntries: () => [{ name }] });
    },
  };
}

/** A page: what it created, and what is in it. `html` strings parse to one element each. */
function page(parse: (html: string) => FakeNode[] = (html) => [new FakeNode(html)]) {
  const created: FakeNode[] = [];
  const head = new FakeNode('head');
  const root = new FakeNode('html');
  const violations = new Set<(event: object) => void>();
  const loads = timing();
  const scope = {
    location: { href: 'https://demo.example/', origin: 'https://demo.example', pathname: '/' },
    document: {
      head,
      documentElement: root,
      createElement(tag: string) {
        const node = new FakeNode(tag);
        created.push(node);
        return node;
      },
      importNode: (node: FakeNode) => node,
      addEventListener: (_type: string, listener: (event: object) => void) =>
        violations.add(listener),
      removeEventListener: (_type: string, listener: (event: object) => void) =>
        violations.delete(listener),
    },
    DOMParser: class {
      parseFromString(html: string) {
        return { body: { childNodes: parse(html) } };
      }
    },
    PerformanceObserver: loads.PerformanceObserver,
  };
  const images = () => created.filter(({ tag }) => tag === 'img');
  const links = () => created.filter(({ tag }) => tag === 'link');
  /** What the probes have in the page. */
  const left = () => [...head.children, ...root.children];
  const violate = (blockedURI: string) => {
    for (const listener of violations) listener({ blockedURI });
  };
  return { scope, head, root, left, images, links, violate, violations, end: loads.end };
}

const PLAN_URL = 'https://api.example/base/plan';
const RESOLVER =
  'https://n-3b7e19c25d4f8a60-qbz3kfm7xw2pdj4a.r.probe.example.com/r.gif?t=h5ry2nw7kd3mq6vb';
const CSS = 'cp/n_3b7e19c25d4f8a60-hw5tdx2kcm4pr7nb/1/s.css';
const CSS_URL = `https://api.example/base/${CSS}`;
// The cut-off path that @nunchi/css-probes names (CUT_OFF_PATH) and the probe server answers.
const { cutOffPath } = JSON.parse(
  readFileSync(
    new URL('../../../css-probes/generated/nunchi-css.v1.vectors.json', import.meta.url),
    'utf8',
  ),
) as { cutOffPath: string };
const CUT_URL = CSS_URL.replace('s.css', cutOffPath);

function run(
  scope: object,
  probes: ProbeParameters,
  options: Partial<PlanProbeOptions> = {},
): { promise: ReturnType<typeof runPlanProbes>; done: () => boolean } {
  let over = false;
  const promise = runPlanProbes({ scope, probes, planUrl: PLAN_URL, ...options }).finally(() => {
    over = true;
  });
  return { promise, done: () => over };
}

const turn = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the resolver probe', () => {
  it.each(['load', 'error'])('is one image, exactly as given, until its %s', async (event) => {
    const { scope, images, left } = page();
    const { promise, done } = run(scope, { resolverProbeUrl: RESOLVER });
    await turn();
    expect(images().map(({ src }) => src)).toEqual([RESOLVER]);
    expect(done()).toBe(false);
    images()[0]?.fire(event);
    expect(await promise).toEqual({ resolverProbeUrl: RESOLVER, cssProbeUrls: [] });
    // Never part of the page.
    expect(left()).toEqual([]);
  });

  it("is not told as requested when the page's policy blocks it", async () => {
    const { scope, images, violate, violations } = page();
    const { promise } = run(scope, { resolverProbeUrl: RESOLVER });
    await turn();
    violate('https://elsewhere.example/r.gif'); // another one's
    violate('inline');
    images()[0]?.fire('error');
    // Browsers report the violation around the image's error, some after it.
    await turn();
    violate(RESOLVER);
    expect(await promise).toEqual({ resolverProbeUrl: null, cssProbeUrls: [] });
    expect(violations.size).toBe(0);
  });

  it('holds the run back no longer than the limit, and is cancelled then', async () => {
    const { scope, images } = page();
    const started = Date.now();
    const { promise } = run(scope, { resolverProbeUrl: RESOLVER }, { limitMs: 30 });
    expect((await promise).resolverProbeUrl).toBe(RESOLVER);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(images()[0]?.src).toBe('');
  });

  it.each(['http://n-1.r.probe.example.com/r.gif', 'javascript:alert(1)', '/r.gif', ''])(
    'is not loaded from %s',
    async (url) => {
      const { scope, images } = page();
      expect((await run(scope, { resolverProbeUrl: url }).promise).resolverProbeUrl).toBeNull();
      expect(images()).toEqual([]);
    },
  );
});

describe('the CSS probes', () => {
  const hit = (bit: number) => `https://api.example/base/${CSS.replace('s.css', `h/${bit}`)}`;
  const withMarkup = (options: Partial<PlanProbeOptions> = {}): Partial<PlanProbeOptions> => ({
    cssProbeMarkup: (url) => `markup for ${url}`,
    ...options,
  });

  it('link the stylesheet with its markup until the loads are over, then go', async () => {
    const { scope, head, root, left, links, end } = page();
    const markup = vi.fn((url: string) => `markup for ${url}`);
    const { promise, done } = run(
      scope,
      { cssProbeStylesheetUrl: CSS },
      { cssProbeMarkup: markup },
    );
    await turn();
    expect(markup).toHaveBeenCalledExactlyOnceWith(CSS_URL);
    expect(links()).toMatchObject([{ rel: 'stylesheet', href: CSS_URL, parentNode: head }]);
    expect(root.children[0]?.children.map(({ tag }) => tag)).toEqual([`markup for ${CSS_URL}`]);
    links()[0]?.fire('load');
    // Loads below the stylesheet's path keep it there; others do not count.
    for (let bit = 0; bit < 3; bit++) {
      end(hit(bit));
      await turn(250);
      expect(done()).toBe(false);
    }
    const started = Date.now();
    end('https://api.example/base/v1/report');
    // Every load once, for the page to show what the probe servers learnt.
    expect(await promise).toEqual({
      resolverProbeUrl: null,
      cssProbeUrls: [CSS_URL, hit(0), hit(1), hit(2)],
    });
    expect(Date.now() - started).toBeLessThan(400);
    expect(left()).toEqual([]);
  });

  it('are hidden by the page itself, before their stylesheet can hide them', async () => {
    const { scope, root } = page();
    const { promise } = run(
      scope,
      { cssProbeStylesheetUrl: CSS },
      withMarkup({ limitMs: 30 }), // it never loads
    );
    await turn();
    const [host] = root.children;
    expect(host?.attributes.get('aria-hidden')).toBe('true');
    expect(host?.attributes.has('inert')).toBe(true);
    expect(Object.fromEntries(host?.styles ?? [])).toMatchObject({
      position: 'fixed important',
      width: '1px important',
      height: '1px important',
      overflow: 'hidden important',
      opacity: '0 important',
      'pointer-events': 'none important',
    });
    await promise;
  });

  it('wait for the frame, and count what loads in it', async () => {
    const frame = new FakeNode('iframe');
    const { scope, links, end } = page(() => {
      const markup = new FakeNode('div');
      markup.append(frame);
      return [markup];
    });
    const inner = timing();
    frame.contentWindow = inner;
    scope.location.origin = new URL(CSS_URL).origin;
    const { promise, done } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup());
    await turn();
    links()[0]?.fire('load');
    end(hit(0));
    // The frame's copy of the stylesheet is on its way, and nothing else ends meanwhile.
    await turn(700);
    expect(done()).toBe(false);
    inner.end(hit(206));
    frame.fire('load');
    expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), hit(206)]);
  });

  it('give a slow link the time that the stylesheet took', async () => {
    const { scope, links, end } = page();
    const { promise, done } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup());
    await turn(300);
    links()[0]?.fire('load');
    end(hit(0));
    // A round trip later the next ones end: longer than the 400 ms that a fast link gets.
    await turn(480);
    expect(done()).toBe(false);
    end(hit(1));
    expect((await promise).cssProbeUrls).toContain(hit(1));
  });

  it('take all the time there is in a browser that lists none of the loads', async () => {
    const { scope, links, end, left } = page();
    const options = withMarkup({ limitMs: 900 });
    const { promise, done } = run(scope, { cssProbeStylesheetUrl: CSS }, options);
    await turn();
    links()[0]?.fire('load');
    // The stylesheet itself is listed: the page links it.
    end(CSS_URL);
    await turn(700);
    expect(done()).toBe(false);
    // With nothing listed, the loads may have been cut off: the cut URL tells the servers so.
    expect((await promise).cssProbeUrls).toEqual([CSS_URL, CUT_URL]);
    expect(left()).toEqual([]);
  });

  it('wait for each image that the markup shows, whatever else was loaded', async () => {
    const { scope, links, end } = page(() => [new FakeNode('a'), new FakeNode('b')]);
    const image = { a: `url("${hit(0)}")`, b: `url("https://elsewhere.example/x.png")` };
    Object.assign(scope, {
      getComputedStyle: ({ tag }: FakeNode) => ({
        backgroundImage: image[tag as keyof typeof image] ?? 'none',
      }),
    });
    const { promise, done } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup());
    await turn();
    links()[0]?.fire('load');
    // A font, say, which Firefox lists also of another origin.
    end(hit(1));
    await turn(700);
    expect(done()).toBe(false);
    end(hit(0));
    expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(1), hit(0)]);
  });

  describe('and the fonts of the stylesheet, which the browser may not list,', () => {
    /** A page whose own font, which its probe markup inherits, never arrives. */
    function withFonts() {
      const frame = new FakeNode('iframe');
      const at = page(() => [new FakeNode('i'), frame]);
      const own = () => ({ family: 'Own', status: 'loading' });
      const fonts = new Set<{ family: string; status: string }>([own()]);
      const inner = new Set<{ family: string; status: string }>();
      let styled = false;
      at.scope.location.origin = new URL(CSS_URL).origin;
      Object.assign(at.scope.document, { fonts });
      Object.assign(at.scope, {
        getComputedStyle: ({ tag }: FakeNode) => ({
          fontFamily: styled && tag === 'i' ? '"ncf 1"' : 'Own, serif',
        }),
      });
      const document = new FakeNode('html');
      document.append(new FakeNode('i'));
      Object.assign(frame, {
        contentDocument: { fonts: inner },
        contentWindow: { ...timing(), document, getComputedStyle: () => ({ fontFamily: 'ncf2' }) },
      });
      return {
        ...at,
        /** The stylesheet is there: the browser makes new objects of every font of the page. */
        link() {
          styled = true;
          fonts.clear();
          fonts.add(own());
          at.links()[0]?.fire('load');
          frame.fire('load');
        },
        fonts,
        inner,
      };
    }

    it.each([
      ['page', 'fonts', '"ncf 1"'],
      ['frame', 'inner', 'ncf2'],
    ] as const)('are waited for: of the %s', async (_name, where, family) => {
      const at = withFonts();
      const { promise, done } = run(at.scope, { cssProbeStylesheetUrl: CSS }, withMarkup());
      await turn();
      const font = { family, status: 'loading' };
      at.link();
      at[where].add(font);
      at.end(hit(0));
      await turn(700);
      expect(done()).toBe(false);
      font.status = 'error';
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0)]);
    });

    it("unlike the page's own", async () => {
      const at = withFonts();
      const { promise, done } = run(at.scope, { cssProbeStylesheetUrl: CSS }, withMarkup());
      await turn();
      at.link();
      at.end(hit(0));
      await turn(700);
      expect(done()).toBe(true);
      // With the hit: the probes ran to their end.
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0)]);
      expect([...at.fonts]).toMatchObject([{ family: 'Own', status: 'loading' }]);
    });
  });

  it.each([
    ['another origin', 'https://demo.example', 'anonymous'],
    ["the page's own", 'https://api.example', null],
  ])('ask with CORS for the stylesheet of %s', async (_name, origin, crossOrigin) => {
    const { scope, links } = page();
    scope.location.origin = origin;
    await run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 20 })).promise;
    expect(links().map((link) => link.crossOrigin)).toEqual([crossOrigin]);
  });

  it("are not told as requested when the page's policy blocks the stylesheet", async () => {
    const { scope, links, violate, left } = page();
    const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup());
    await turn();
    links()[0]?.fire('error');
    violate(CSS_URL);
    expect(await promise).toEqual({ resolverProbeUrl: null, cssProbeUrls: [] });
    expect(left()).toEqual([]);
  });

  it('take no focus, also in a browser without inert', async () => {
    const button = new FakeNode('button');
    const { scope } = page(() => {
      const markup = new FakeNode('div');
      markup.append(button);
      return [markup];
    });
    await run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 30 })).promise;
    expect(button.tabIndex).toBe(-1);
  });

  it('go at once when the stylesheet does not load', async () => {
    const { scope, left, links } = page();
    const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup());
    await turn();
    links()[0]?.fire('error');
    // It was asked for, which tells its server of the visit.
    expect((await promise).cssProbeUrls).toEqual([CSS_URL]);
    expect(left()).toEqual([]);
  });

  it('go when the time is over', async () => {
    const { scope, head, left } = page();
    const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 40 }));
    await turn();
    expect(head.children).toHaveLength(1);
    await promise;
    expect(left()).toEqual([]);
  });

  // Firefox lists no image of a stylesheet of another origin, and does list those of a sheet that
  // the page makes: the page adopts a copy of the rules, and the stylesheet applies nowhere.
  // Chromium and WebKit link it as it is.
  describe('of another origin', () => {
    const rules = [
      { type: 1, cssText: '#a { background-image: url("h/0"); }' },
      { type: 5, cssText: '@font-face { font-family: ncf1; src: url("h/1"); }' },
    ];
    const withSheets = (constructable: boolean) => {
      const at = page();
      const document = at.scope.document as typeof at.scope.document & {
        adoptedStyleSheets: { text: string }[];
      };
      document.adoptedStyleSheets = [];
      // Gecko: the only engine that takes -moz-appearance.
      Object.assign(at.scope, {
        CSS: { supports: (property: string) => property === '-moz-appearance' },
      });
      if (constructable) {
        Object.assign(at.scope, {
          CSSStyleSheet: class {
            text = '';
            replaceSync(text: string) {
              this.text = text;
            }
          },
        });
      }
      return { ...at, document };
    };

    it('are made by a copy of its rules that the page adopts', async () => {
      const { scope, links, document, end } = withSheets(true);
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 2000 }));
      await turn();
      const [link] = links();
      expect(link).toMatchObject({ crossOrigin: 'anonymous', media: '' });
      // The markup comes once the stylesheet is in and off.
      expect(document.documentElement.children).toHaveLength(0);
      const sheet = { cssRules: rules, disabled: false };
      Object.assign(link as object, { sheet });
      link?.fire('load');
      await turn();
      expect(sheet.disabled).toBe(true);
      expect(document.documentElement.children).toHaveLength(1);
      expect(document.adoptedStyleSheets.map(({ text }) => text)).toEqual([
        `#a { background-image: url("${CSS_URL.replace('s.css', 'h/0')}"); }\n` +
          `@font-face { font-family: ncf1; src: url("${CSS_URL.replace('s.css', 'h/1')}"); }`,
      ]);
      end(hit(0));
      await promise;
      // Off the page again with the probes.
      expect(document.adoptedStyleSheets).toEqual([]);
    });

    it('come from the stylesheet as it is, with its markup at once, outside Gecko', async () => {
      const { scope, links, root, document, end } = withSheets(true);
      Object.assign(scope, { CSS: { supports: () => false } });
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 2000 }));
      await turn();
      const [link] = links();
      expect(link).toMatchObject({ crossOrigin: 'anonymous', href: CSS_URL });
      expect(root.children).toHaveLength(1);
      const sheet = { cssRules: rules, disabled: false };
      Object.assign(link as object, { sheet });
      link?.fire('load');
      await turn();
      expect(sheet.disabled).toBe(false);
      expect(document.adoptedStyleSheets).toEqual([]);
      end(hit(0));
      await promise;
    });

    it('come from the stylesheet itself where the page makes no sheet', async () => {
      const { scope, links, document, end } = withSheets(false);
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 2000 }));
      await turn();
      const [link] = links();
      const sheet = { cssRules: rules, disabled: false };
      Object.assign(link as object, { sheet });
      link?.fire('load');
      await turn();
      expect(sheet.disabled).toBe(false);
      expect(document.documentElement.children).toHaveLength(1);
      expect(document.adoptedStyleSheets).toEqual([]);
      end(hit(0));
      await promise;
    });
  });

  // Issue #83: loads that the limit cut off read as false conditions unless the servers learn of
  // the cut.
  describe('cut off by the limit', () => {
    it('load the cut URL once off the page, and hold the run back until it answers', async () => {
      // The image of the second probe is never listed.
      const { scope, links, images, left, end } = page(() => [
        new FakeNode('a'),
        new FakeNode('b'),
      ]);
      const image = { a: `url("${hit(0)}")`, b: `url("${hit(9)}")` };
      Object.assign(scope, {
        getComputedStyle: ({ tag }: FakeNode) => ({
          backgroundImage: image[tag as keyof typeof image] ?? 'none',
        }),
      });
      const { promise, done } = run(
        scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ limitMs: 300 }),
      );
      await turn();
      links()[0]?.fire('load');
      // A load ends now and then, so they are never quiet before the time is over.
      for (let bit = 0; bit < 3; bit++) {
        end(hit(bit));
        await turn(100);
      }
      await turn(100);
      expect(images()).toHaveLength(1);
      const [cut] = images();
      expect(cut).toMatchObject({ src: CUT_URL, referrerPolicy: 'no-referrer' });
      // The probes are off the page before it, and the cut image is never on it.
      expect(left()).toEqual([]);
      await turn(100);
      expect(done()).toBe(false);
      cut?.fire('error'); // the probe server answers 204
      const report = await promise;
      expect(report.cssProbeUrls).toEqual([CSS_URL, hit(0), hit(1), hit(2), CUT_URL]);
      // The payload tells the server too, with the catalog version of the stylesheet's path.
      expect(report.cssCutOff).toBe(1);
    });

    it('wait for the cut URL no longer than two round trips of the stylesheet', async () => {
      const { scope, links, images } = page();
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 900 }));
      await turn(300);
      links()[0]?.fire('load');
      // Nothing is listed: the loads may have been cut off.
      const timedOut = Date.now() + 600;
      await promise;
      const waited = Date.now() - timedOut;
      // The stylesheet took about 300 ms, so the cut URL gets about 600 ms, and is then cancelled.
      expect(waited).toBeGreaterThan(450);
      expect(waited).toBeLessThan(1200);
      expect(images()[0]?.src).toBe('');
    });

    it('are not when every listed load had arrived, though it was not quiet yet', async () => {
      // Review of #94: the last load came 200 ms before the limit, and it was the only image.
      const { scope, links, images, end } = page(() => [new FakeNode('a')]);
      Object.assign(scope, { getComputedStyle: () => ({ backgroundImage: `url("${hit(0)}")` }) });
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 900 }));
      await turn();
      links()[0]?.fire('load');
      await turn(700);
      end(hit(0));
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0)]);
      expect(images()).toEqual([]);
    });

    /** Markup of two probes: an image, and the image-set() given. */
    const withImageSet = (set: string) => {
      const at = page(() => [new FakeNode('a'), new FakeNode('b')]);
      const image = { a: `url("${hit(0)}")`, b: set };
      Object.assign(at.scope, {
        getComputedStyle: ({ tag }: FakeNode) => ({
          backgroundImage: image[tag as keyof typeof image] ?? 'none',
        }),
      });
      return at;
    };

    it('are when no candidate of an image-set() by resolution was listed', async () => {
      // Review of #94: such a set always loads one of its candidates.
      const { scope, links, images, end } = withImageSet(`image-set(url("${hit(1)}") 1x)`);
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 900 }));
      await turn();
      links()[0]?.fire('load');
      await turn(700);
      end(hit(0));
      await turn(300);
      images()[0]?.fire('error');
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), CUT_URL]);
    });

    it('are not when a candidate of every image-set() by resolution was listed', async () => {
      // The catalog has one on every page: it must not mark every page whose last load was late.
      const { scope, links, images, end } = withImageSet(
        `image-set(url("${hit(1)}") 1x, url("${hit(2)}") 2x)`,
      );
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 900 }));
      await turn();
      links()[0]?.fire('load');
      await turn(700);
      end(hit(0));
      end(hit(2));
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), hit(2)]);
      expect(images()).toEqual([]);
    });

    it('are not when an image-set() of types it cannot tell loaded nothing, a round trip after', async () => {
      // The browser may have none of its types: then it is no load to wait for.
      const { scope, links, images, end } = withImageSet(
        `image-set(url("${hit(1)}") type("image/avif"))`,
      );
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 900 }));
      await turn();
      links()[0]?.fire('load');
      await turn(700);
      end(hit(0));
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0)]);
      expect(images()).toEqual([]);
    });

    it('are when an image-set() of types it cannot tell loaded nothing, and the last load was late', async () => {
      // The stylesheet took about 300 ms, and the last load came 100 ms before the limit.
      const { scope, links, images, end } = withImageSet(
        `image-set(url("${hit(1)}") type("image/avif"))`,
      );
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 900 }));
      await turn(300);
      links()[0]?.fire('load');
      await turn(500);
      end(hit(0));
      await turn(300);
      images()[0]?.fire('error');
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), CUT_URL]);
    });

    it('wait for a candidate of an image-set() by resolution before they end', async () => {
      // Third review of #94: they ended once the plain images were in and it was quiet.
      const { scope, links, images, end } = withImageSet(`image-set(url("${hit(1)}") 1x)`);
      const { promise, done } = run(
        scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ limitMs: 2000 }),
      );
      await turn();
      links()[0]?.fire('load');
      end(hit(0));
      await turn(800);
      expect(done()).toBe(false);
      end(hit(1));
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), hit(1)]);
      expect(images()).toEqual([]);
    });

    /** Decodes the types given, and fails to decode any other, as a browser that lacks it. */
    const decoding = (scope: object, ...types: string[]) => {
      const decoded: string[] = [];
      Object.assign(scope, {
        Blob: globalThis.Blob,
        atob: globalThis.atob,
        createImageBitmap: async (blob: Blob) => {
          decoded.push(blob.type);
          if (!types.includes(blob.type)) throw new DOMException('', 'InvalidStateError');
          return { close: () => undefined };
        },
      });
      return decoded;
    };

    it('are when an image-set() of a type the browser decodes loaded nothing', async () => {
      // Third review of #94: a late load of a type it has read as one it lacks.
      const at = withImageSet(`image-set(url("${hit(1)}") 1x type("image/avif"))`);
      const decoded = decoding(at.scope, 'image/avif');
      const { promise } = run(
        at.scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ limitMs: 900 }),
      );
      await turn();
      at.links()[0]?.fire('load');
      await turn(500);
      at.end(hit(0));
      await turn(500);
      at.images()[0]?.fire('error');
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), CUT_URL]);
      expect(decoded).toEqual(['image/avif']);
    });

    it('are not when an image-set() of a type the browser lacks loaded nothing', async () => {
      // The last load came 100 ms before the limit, less than a round trip of the stylesheet.
      const at = withImageSet(`image-set(url("${hit(1)}") 1x type("image/jxl"))`);
      decoding(at.scope, 'image/avif');
      const { promise } = run(
        at.scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ limitMs: 900 }),
      );
      await turn(300);
      at.links()[0]?.fire('load');
      await turn(500);
      at.end(hit(0));
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0)]);
      expect(at.images()).toEqual([]);
    });

    /**
     * Shows CSS's choice in an image-set() of each sample and the 3-pixel PNG: the sample where it
     * takes the type (one of those given), the PNG where it does not.
     */
    const choosing = (
      scope: { document: { createElement(tag: string): FakeNode } },
      ...types: string[]
    ) => choosingAt(1, scope, ...types);
    /** As `choosing`, on a page that a zoom or a scale makes `scale` times as large. */
    const choosingAt = (
      scale: number,
      scope: { document: { createElement(tag: string): FakeNode } },
      ...types: string[]
    ) => {
      const create = scope.document.createElement.bind(scope.document);
      scope.document.createElement = (tag: string) =>
        Object.assign(create(tag), {
          getBoundingClientRect(this: FakeNode) {
            const content = this.styles.get('content') ?? '';
            if (!content.startsWith('image-set(')) return { width: 0 };
            return {
              width: (types.some((type) => content.includes(`type("${type}")`)) ? 1 : 3) * scale,
            };
          },
        });
    };

    it('are not when an image-set() of a type CSS does not take loaded nothing, though decoded', async () => {
      // Fourth review of #94: the browser decodes the type, and CSS takes no candidate of it.
      const at = withImageSet(`image-set(url("${hit(1)}") 1x type("image/avif"))`);
      decoding(at.scope, 'image/avif');
      choosing(at.scope);
      const { promise } = run(
        at.scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ limitMs: 900 }),
      );
      await turn(300);
      at.links()[0]?.fire('load');
      await turn(500);
      at.end(hit(0));
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0)]);
      expect(at.images()).toEqual([]);
      expect(at.left()).toEqual([]);
    });

    it('tell the type CSS takes on a page three times as large', async () => {
      // Fifth review of #94: there a 1-pixel sample is as wide as the 3-pixel PNG at its own size.
      const at = withImageSet(`image-set(url("${hit(1)}") 1x type("image/avif"))`);
      decoding(at.scope);
      choosingAt(3, at.scope, 'image/avif');
      const { promise } = run(
        at.scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ limitMs: 900 }),
      );
      await turn();
      at.links()[0]?.fire('load');
      await turn(500);
      at.end(hit(0));
      await turn(500);
      at.images()[0]?.fire('error');
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), CUT_URL]);
    });

    it('are when an image-set() of a type CSS takes loaded nothing, though not decoded', async () => {
      const at = withImageSet(`image-set(url("${hit(1)}") 1x type("image/jxl"))`);
      decoding(at.scope, 'image/avif');
      choosing(at.scope, 'image/jxl');
      const { promise } = run(
        at.scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ limitMs: 900 }),
      );
      await turn();
      at.links()[0]?.fire('load');
      await turn(500);
      at.end(hit(0));
      await turn(500);
      at.images()[0]?.fire('error');
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), CUT_URL]);
    });

    it('are not when the loads were over', async () => {
      const { scope, links, images, end } = page();
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 2000 }));
      await turn();
      links()[0]?.fire('load');
      end(hit(0));
      const report = await promise;
      expect(report.cssProbeUrls).toEqual([CSS_URL, hit(0)]);
      expect(report).not.toHaveProperty('cssCutOff');
      expect(images()).toEqual([]);
    });

    it('are not when the browser lists no image of the markup, and the rest is over', async () => {
      // Firefox lists the fonts of a stylesheet of another origin, and none of its images: the
      // probes take all the time there is, but nothing shows that a load was cut off.
      const { scope, links, images, end } = page(() => [new FakeNode('a')]);
      Object.assign(scope, {
        getComputedStyle: () => ({ backgroundImage: `url("${hit(0)}")` }),
      });
      const { promise, done } = run(
        scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ limitMs: 900 }),
      );
      await turn();
      links()[0]?.fire('load');
      end(hit(1)); // a font
      await turn(600);
      expect(done()).toBe(false);
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(1)]);
      expect(images()).toEqual([]);
    });

    it('are when the browser lists some of the images and not all', async () => {
      const { scope, links, images, end } = page(() => [new FakeNode('a'), new FakeNode('b')]);
      const image = { a: `url("${hit(0)}")`, b: `url("${hit(1)}")` };
      Object.assign(scope, {
        getComputedStyle: ({ tag }: FakeNode) => ({
          backgroundImage: image[tag as keyof typeof image] ?? 'none',
        }),
      });
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 600 }));
      await turn();
      links()[0]?.fire('load');
      end(hit(0));
      await turn(650);
      images()[0]?.fire('error');
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0), CUT_URL]);
    });

    it('are not when the run is stopped', async () => {
      const { scope, links, images, end } = page();
      const controller = new AbortController();
      const { promise } = run(
        scope,
        { cssProbeStylesheetUrl: CSS },
        withMarkup({ signal: controller.signal, limitMs: 60_000 }),
      );
      await turn();
      links()[0]?.fire('load');
      end(hit(0));
      controller.abort();
      expect((await promise).cssProbeUrls).toEqual([CSS_URL, hit(0)]);
      expect(images()).toEqual([]);
    });

    it("are not told as requested when the page's policy blocks the cut URL", async () => {
      const { scope, links, images, violate } = page();
      const { promise } = run(scope, { cssProbeStylesheetUrl: CSS }, withMarkup({ limitMs: 200 }));
      await turn();
      links()[0]?.fire('load');
      await turn(250);
      images()[0]?.fire('error');
      violate(CUT_URL);
      const report = await promise;
      expect(report.cssProbeUrls).toEqual([CSS_URL]);
      // The payload still tells the server, which never saw the cut URL.
      expect(report.cssCutOff).toBe(1);
    });
  });

  // docs/specs/dedup.md, "Probe parameters": a plan cannot load a stylesheet from anywhere else.
  it.each([
    `/${CSS}`,
    `https://other.example/${CSS}`,
    `//other.example/${CSS}`,
    `../${CSS}`,
    'cp/../../s.css',
    './s.css',
    `${CSS}?x=1`,
    `${CSS}#x`,
    'javascript:alert(1)',
    '',
  ])('leave %j alone', async (path) => {
    const { scope, links } = page();
    const markup = vi.fn(() => 'm');
    await run(scope, { cssProbeStylesheetUrl: path }, { cssProbeMarkup: markup }).promise;
    expect(markup).not.toHaveBeenCalled();
    expect(links()).toEqual([]);
  });

  it.each([
    ['the page gives no markup', undefined],
    ['it has none of that version', () => null],
    ['it fails to give it', () => Promise.reject(new Error('no such chunk'))],
    ['it never gives it', () => new Promise<null>(() => {})],
  ])('are not loaded when %s', async (_name, cssProbeMarkup) => {
    const { scope, links, left } = page();
    await run(scope, { cssProbeStylesheetUrl: CSS }, { cssProbeMarkup, limitMs: 40 }).promise;
    expect(links()).toEqual([]);
    expect(left()).toEqual([]);
  });
});

describe('a stopped run', () => {
  const both = { resolverProbeUrl: RESOLVER, cssProbeStylesheetUrl: CSS };

  it('starts no probe', async () => {
    const { scope, images, links } = page();
    const markup = vi.fn(() => 'm');
    const { promise } = run(scope, both, {
      cssProbeMarkup: markup,
      signal: AbortSignal.abort(),
    });
    expect(await promise).toEqual({ resolverProbeUrl: null, cssProbeUrls: [] });
    expect(markup).not.toHaveBeenCalled();
    expect([...images(), ...links()]).toEqual([]);
  });

  it('waits for none, cancels the image and takes the CSS probes off the page', async () => {
    const { scope, head, root, left, images } = page();
    const controller = new AbortController();
    const { promise } = run(scope, both, {
      cssProbeMarkup: () => 'm',
      signal: controller.signal,
      limitMs: 60_000,
    });
    await turn();
    expect([head.children.length, root.children.length]).toEqual([1, 1]);
    controller.abort();
    await promise;
    expect(left()).toEqual([]);
    expect(images()[0]?.src).toBe('');
  });
});

describe('the ICE servers', () => {
  const servers = [
    { urls: ['stun:stun-a.probe.example.com:3478'] },
    { urls: ['turn:stun-a.probe.example.com:3478?transport=udp'], username: 'u', credential: 'c' },
  ];
  const other: Collector = { ...iceCollector, id: 'env.navigator' };

  it('go to media.ice unchanged', async () => {
    const given: unknown[] = [];
    class RTCPeerConnection {
      constructor(configuration: unknown) {
        given.push(configuration);
        throw new Error('enough');
      }
    }
    const [first, ice] = withIceServers([other, iceCollector], { iceServers: servers });
    expect(first).toBe(other);
    await expect(ice?.collect(fakeContext({ RTCPeerConnection }))).rejects.toThrow('enough');
    expect(given).toEqual([{ iceServers: servers }]);
  });

  it('are told once media.ice starts to gather with them, without their credentials', async () => {
    const onGather = vi.fn();
    const [ice] = withIceServers([iceCollector], { iceServers: servers }, onGather);
    expect(onGather).not.toHaveBeenCalled();
    await ice?.collect(fakeContext({ RTCPeerConnection: class {} })).catch(() => undefined);
    expect(onGather).toHaveBeenCalledExactlyOnceWith([
      'stun:stun-a.probe.example.com:3478',
      'turn:stun-a.probe.example.com:3478?transport=udp',
    ]);
  });

  it('add no collector that the page did not pass', () => {
    expect(withIceServers([other], { iceServers: servers })).toEqual([other]);
  });

  it.each([undefined, {}, { iceServers: [] }])('leave the list alone in %j', (probes) => {
    expect(withIceServers([iceCollector], probes)).toEqual([iceCollector]);
  });
});

describe('collect()', () => {
  const navigator: Collector = {
    id: 'env.navigator',
    version: 1,
    tier: 'T1',
    stability: 'M',
    cost: 'cheap',
    contexts: ['window'],
    timeoutMs: 1000,
    collect: async () => ({}),
  };
  const planOf = (mode: string) => ({
    planVersion: 1,
    planId: 'p_0123456789abcdef',
    mode,
    reason: mode === 'none' ? 'rate-limited' : 'new-browser',
    collect: ['env.navigator'],
    issuedAt: '2026-12-02T00:00:00Z',
    expiresAt: '2026-12-02T00:05:00Z',
    probes: { resolverProbeUrl: RESOLVER, cssProbeStylesheetUrl: CSS },
  });
  const start = (mode: string, sid: string) => {
    const at = page();
    const requests: string[] = [];
    const fetch = async (url: string) => {
      requests.push(url);
      const body = url.endsWith('/plan') ? planOf(mode) : { status: 'stored', nonce: 'n_next' };
      return new Response(JSON.stringify(body));
    };
    const markup = vi.fn((_url: string) => 'm');
    const onProbes = vi.fn();
    const done = collect({
      endpoint: 'https://api.example/base',
      sid,
      nonce: 'n_3b7e19c25d4f8a60',
      collectors: [navigator],
      contexts: false,
      scope: at.scope,
      fetch,
      cssProbeMarkup: markup,
      onProbes,
    });
    return { ...at, requests, markup, onProbes, done };
  };

  it('sends the payload only once the probes have ended', async () => {
    const { requests, images, links, markup, onProbes, done } = start('full', 's_probes_full');
    await vi.waitFor(() => expect(links()).toHaveLength(1));
    // Resolved against the URL of the plan request.
    expect(markup).toHaveBeenCalledWith(CSS_URL);
    links()[0]?.fire('error');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requests).toEqual(['https://api.example/base/plan']);
    expect(onProbes).not.toHaveBeenCalled();
    images()[0]?.fire('load');
    expect((await done).status).toBe('sent');
    expect(onProbes).toHaveBeenCalledExactlyOnceWith({
      iceServers: [],
      resolverProbeUrl: RESOLVER,
      cssProbeUrls: [CSS_URL],
    });
    expect(requests.at(-1)).toBe('https://api.example/base/collect');
  });

  // The cut URL can be cancelled, or reach the probe server after the payload has used the nonce
  // up: the payload tells the server that the CSS probes were cut off.
  it('tells in the payload that the limit cut the CSS probes off', async () => {
    const at = page();
    const bodies: string[] = [];
    const done = collect({
      endpoint: 'https://api.example/base',
      sid: 's_probes_cut',
      nonce: 'n_3b7e19c25d4f8a60',
      collectors: [navigator],
      contexts: false,
      scope: at.scope,
      fetch: async (url: string, init?: RequestInit) => {
        if (url.endsWith('/collect'))
          bodies.push(await new Response(init?.body as BodyInit).text());
        const plan = { ...planOf('full'), probes: { cssProbeStylesheetUrl: CSS } };
        return Response.json(url.endsWith('/plan') ? plan : { status: 'stored', nonce: 'n_next' });
      },
      cssProbeMarkup: () => 'm',
    });
    await vi.waitFor(() => expect(at.links()).toHaveLength(1));
    at.links()[0]?.fire('load');
    // Nothing is listed until the limit: the loads may have been cut off.
    await vi.waitFor(() => expect(at.images()[0]?.src).toBe(CUT_URL), { timeout: 7000 });
    at.images()[0]?.fire('error');
    expect((await done).status).toBe('sent');
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0] ?? '{}').probes).toEqual({ cssCutOff: 1 });
  }, 10_000);

  describe('when the visitor leaves while the probes are under way', () => {
    const kept = () => {
      const entries = new Map<string, string>();
      return {
        entries,
        get length() {
          return entries.size;
        },
        key: (index: number) => [...entries.keys()][index] ?? null,
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => void entries.set(key, value),
        removeItem: (key: string) => void entries.delete(key),
      };
    };
    const bodyOf = async (body: Blob | Uint8Array) =>
      JSON.parse(await new Response(body as BodyInit).text());

    function leaving(sid: string) {
      const at = page();
      const leave = new Set<() => void>();
      const beacons: { url: string; body: Blob }[] = [];
      const requests: { url: string; body: Uint8Array }[] = [];
      const storage = kept();
      Object.assign(at.scope, {
        sessionStorage: storage,
        navigator: {
          sendBeacon: (url: string, body: Blob) => {
            beacons.push({ url, body });
            return true;
          },
        },
        addEventListener: (type: string, listener: () => void) =>
          type === 'pagehide' && leave.add(listener),
        removeEventListener: (_type: string, listener: () => void) => leave.delete(listener),
      });
      const stop = new AbortController();
      const run = (signal: AbortSignal) =>
        collect({
          endpoint: 'https://api.example/base',
          sid,
          nonce: 'n_3b7e19c25d4f8a60',
          collectors: [{ ...navigator, collect: async () => ({ userAgent: 'mine' }) }],
          contexts: false,
          scope: at.scope,
          fetch: async (url: string, init?: RequestInit) => {
            requests.push({ url, body: init?.body as Uint8Array });
            const plan = { ...planOf('full'), probes: { resolverProbeUrl: RESOLVER } };
            return Response.json(url.endsWith('/plan') ? plan : { status: 'stored', nonce: 'n' });
          },
          signal,
        });
      const go = () => {
        for (const listener of leave) listener();
      };
      const pending = () => [...storage.entries.keys()].filter((key) => key.includes('pending'));
      const done = run(stop.signal);
      /** Until the payload is ready for the beacon. */
      const ready = () =>
        vi.waitFor(async () => {
          expect(pending()).toHaveLength(1);
          await turn(50);
        });
      return { ...at, beacons, requests, stop, go, pending, done, ready, run };
    }

    it('sends what was collected', async () => {
      const { beacons, requests, images, go, done, ready } = leaving('s_probes_leave');
      await ready();
      go();
      expect(beacons.map(({ url }) => url)).toEqual([
        'https://api.example/base/collect?transport=beacon',
      ]);
      const beacon = await bodyOf(beacons[0]?.body as Blob);
      expect(beacon).toMatchObject({
        nonce: 'n_3b7e19c25d4f8a60',
        attempt: 1,
        signals: [{ id: 'env.navigator', raw: { userAgent: 'mine' } }],
      });
      // A page that comes back sends the same payload, once the probes have ended.
      expect(requests).toHaveLength(1);
      images()[0]?.fire('load');
      expect((await done).status).toBe('sent');
      expect(await bodyOf(requests.at(-1)?.body as Uint8Array)).toEqual({ ...beacon, attempt: 2 });
    });

    it('sends and keeps nothing once it was stopped', async () => {
      const { beacons, requests, stop, go, pending, done, ready } = leaving('s_probes_stop');
      await ready();
      stop.abort();
      go();
      expect((await done).status).toBe('stopped');
      go();
      expect(beacons).toEqual([]);
      expect(requests).toHaveLength(1);
      expect(pending()).toEqual([]);
    });

    it('uses up its nonce, also when it is stopped afterwards', async () => {
      const { requests, stop, go, done, ready, run } = leaving('s_probes_leave_stop');
      await ready();
      go();
      stop.abort();
      expect((await done).status).toBe('stopped');
      expect(await run(new AbortController().signal)).toMatchObject({
        status: 'skipped',
        error: { name: 'NonceUnavailable' },
      });
      expect(requests).toHaveLength(1);
    });
  });

  it('runs no probe of a plan that asks for nothing', async () => {
    const { images, links, done } = start('none', 's_probes_none');
    expect((await done).status).toBe('skipped');
    expect([...images(), ...links()]).toEqual([]);
  });
});
