import { familyNames } from '../collectors/css/page-fonts.js';
import { createIceCollector } from '../collectors/network/index.js';
import { type ProbeParameters, resolveCssProbeStylesheet } from './payload.js';
import { readProp } from './read.js';
import type { Collector } from './types.js';

// The probes of a collection plan (docs/specs/dedup.md, "Probe parameters"): loads and connections
// that the deployment's own probe servers observe. They belong to the page's unused nonce, which
// the main payload uses up, so the main run ends them before it sends that payload:
//
// - `iceServers` go to the `media.ice` collector, when the page passes it (`networkCollectors`);
// - `resolverProbeUrl` is loaded once, as an image: only the visitor's DNS resolver sees its name;
// - `cssProbeStylesheetUrl` is linked together with the markup it measures, which the page gives.

/**
 * The probes hold the payload back no longer than this, and then the CSS probes' cut URL, when
 * their loads were cut off, at most `CSS_CUT_MAX_MS` more.
 */
export const PROBE_LIMIT_MS = 5000;
/** The CSS probes' loads count as over once none has ended for this long, at least. */
const CSS_QUIET_MS = 400;
/** A load takes about a round trip, as the stylesheet did: the quiet time leaves room for more. */
const CSS_QUIET_ROUNDS = 2;
const CSS_POLL_MS = 50;
/**
 * The path, below the stylesheet's, that marks loads cut off: when the limit takes the CSS probes
 * off the page before their loads are over, the SDK loads it once (issue #83). Its server records
 * it, and the decoder then leaves the bits that did not load out instead of reading them as
 * false (`CUT_OFF_PATH` of `@nunchi/css-probes`).
 */
const CSS_CUT_OFF_PATH = 'cutoff';
/** How long the cut URL may take, at least and at most; in between, two stylesheet round trips. */
const CSS_CUT_MIN_MS = 400;
const CSS_CUT_MAX_MS = 2000;
/**
 * A small white image of each type that an image-set() probe of the catalog names (1 pixel wide,
 * JPEG XL's 8). The browser decodes one only when it has its type, as it then loads a candidate of
 * that type: so a probe's missing load of a type it has is one the limit cut off, and of a type it
 * lacks no load at all.
 */
export const TYPE_SAMPLES: Readonly<Record<string, string>> = {
  'image/avif':
    'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAIAAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAAQAAAAEAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAKG1kYXQSAAoIGAAGiAhoNCAyEh7Hh4VZ3///4sAAAJA1jjx9Nw==',
  'image/webp': 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
  'image/jxl': '/wpBQCQIAgEAVABLGIsVwklBXiACgP4AAAAAAAAAAAA=',
};
/**
 * A white PNG of 3 by 3 pixels: the other candidate of the image-set() that asks CSS whether it
 * takes a type (`typeChoice`). The samples are 1 or 8 pixels wide, so the width tells which won,
 * measured against an element that shows this PNG alone (`TYPE_REFERENCE`): a zoom or a scale of
 * the page changes both alike.
 */
export const TYPE_FALLBACK =
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAAAAABzQ+pjAAAAD0lEQVR42mP8z8DAxADBAAslAQUlTV8lAAAAAElFTkSuQmCC';
/** The `content` of the element that shows the PNG alone, in the same way. */
export const TYPE_REFERENCE = `image-set(url("data:image/png;base64,${TYPE_FALLBACK}") 1x type("image/png"))`;
/**
 * The `content` that shows the sample of `type` where CSS takes its type in an image-set(), and
 * the PNG where it does not: the browser picks a candidate before it loads any, by its type.
 */
export function typeChoice(type: string): string | undefined {
  const sample = TYPE_SAMPLES[type];
  if (sample === undefined) return undefined;
  return (
    `image-set(url("data:${type};base64,${sample}") 1x type("${type}"), ` +
    `url("data:image/png;base64,${TYPE_FALLBACK}") 1x type("image/png"))`
  );
}
/** Lets an element that shows an image take the image's own size, whatever the page's rules. */
const AT_IMAGE_SIZE = [
  ['position', 'absolute'],
  ['left', '0'],
  ['top', '0'],
  ['display', 'inline-block'],
  ['width', 'auto'],
  ['height', 'auto'],
  ['min-width', '0'],
  ['min-height', '0'],
  ['max-width', 'none'],
  ['max-height', 'none'],
  ['margin', '0'],
  ['padding', '0'],
  ['border', '0'],
  ['box-sizing', 'content-box'],
] as const;
/** How long after a failed image its policy violation may be reported. */
const VIOLATION_MS = 50;

/**
 * Given the URL of a plan's CSS probe stylesheet, the markup that the stylesheet measures, with
 * that URL in place (`embedMarkup` of `@nunchi/css-probes`); `null` without markup of its version.
 */
export type CssProbeMarkup = (stylesheetUrl: string) => string | null | Promise<string | null>;

/** What the probes of a plan requested, for a page that shows its visitor what was sent. */
export interface ProbeReport {
  /** The STUN and TURN URLs that `media.ice` gathered with. */
  readonly iceServers: readonly string[];
  /** The resolver probe's URL, when its image was requested. */
  readonly resolverProbeUrl: string | null;
  /**
   * The URLs that the CSS probes loaded, the stylesheet's first. Each tells the probe servers one
   * thing about the browser. They are those that the browser lists (Resource Timing), which
   * may not be all: WebKit at times leaves out a font, and Firefox an image where the SDK could
   * not copy the stylesheet's rules (`adoptedStyleSheets`). When
   * the limit cut their loads off, the last is the URL that tells the servers so (`…/cutoff`).
   */
  readonly cssProbeUrls: readonly string[];
}

export interface PlanProbeOptions {
  readonly scope: object;
  readonly probes: ProbeParameters | undefined;
  /** The absolute URL that the plan was asked for at. */
  readonly planUrl: string;
  readonly cssProbeMarkup?: CssProbeMarkup | undefined;
  /** Once it aborts, no probe starts, and those under way end. */
  readonly signal?: AbortSignal | undefined;
  readonly limitMs?: number;
}

/**
 * The collectors of a run whose plan has `probes`: `media.ice` gathers with the plan's STUN and
 * TURN servers, which are passed on unchanged. The list gains no collector. `onGather` gets the
 * URLs when the collector starts to gather with them.
 */
export function withIceServers(
  collectors: readonly Collector[],
  probes: ProbeParameters | undefined,
  onGather: (urls: readonly string[]) => void = () => undefined,
): readonly Collector[] {
  const servers: unknown = probes?.iceServers;
  if (!Array.isArray(servers) || servers.length === 0) return collectors;
  const ice = createIceCollector({ iceServers: servers as readonly RTCIceServer[] });
  const collect: Collector['collect'] = (ctx) => {
    onGather((ice.params?.iceServers ?? []) as readonly string[]);
    return ice.collect(ctx);
  };
  return collectors.map((collector) =>
    collector.id === 'media.ice' ? { ...ice, collect } : collector,
  );
}

/**
 * Runs the resolver and CSS probes of a plan. Resolves with what they requested once they have
 * ended, at the latest after `PROBE_LIMIT_MS` or when the run is stopped; never rejects. A probe
 * that fails leaves its value out of the evidence, and the run goes on.
 */
/** What the probes of a plan did: the page's report, and what the payload tells the server. */
export interface PlanProbesResult extends Omit<ProbeReport, 'iceServers'> {
  /**
   * The catalog version of the CSS probes, when the limit cut their loads off. The payload says so
   * (`probes.cssCutOff`), as the cut URL does: that request can be cancelled, or come after the
   * payload, and the probe server then has no record of it.
   */
  readonly cssCutOff?: number;
}

export async function runPlanProbes(options: PlanProbeOptions): Promise<PlanProbesResult> {
  const { scope, probes, signal } = options;
  const requested = { resolverProbeUrl: null as string | null, cssProbeUrls: new Set<string>() };
  let cssCutOff: number | undefined;
  const report = (): PlanProbesResult => ({
    resolverProbeUrl: requested.resolverProbeUrl,
    cssProbeUrls: [...requested.cssProbeUrls].sort(
      (a, b) => Number(b.endsWith('/s.css')) - Number(a.endsWith('/s.css')),
    ),
    ...(cssCutOff !== undefined ? { cssCutOff } : {}),
  });
  const document = readProp(scope, 'document') as Document | undefined;
  if (!probes || !document || signal?.aborted) return report();
  const { resolverProbeUrl, cssProbeStylesheetUrl } = probes;
  const resolver =
    typeof resolverProbeUrl === 'string' && isHttps(resolverProbeUrl) ? resolverProbeUrl : null;
  const stylesheet =
    typeof cssProbeStylesheetUrl === 'string' && options.cssProbeMarkup
      ? resolveCssProbeStylesheet(cssProbeStylesheetUrl, options.planUrl)
      : null;
  if (!resolver && !stylesheet) return report();

  const limit = new Limit(options.limitMs ?? PROBE_LIMIT_MS, signal);
  const quietly = (probe: Promise<void> | null) => probe?.catch(() => undefined);
  const resolverProbe = resolver
    ? loadResolverProbe(document, resolver, limit, () => {
        requested.resolverProbeUrl = resolver;
      })
    : null;
  const cssProbes = stylesheet
    ? loadCssProbes(
        scope,
        document,
        stylesheet,
        options,
        limit,
        (url) => requested.cssProbeUrls.add(url),
        () => {
          cssCutOff = catalogVersionOf(stylesheet);
        },
      )
    : null;
  await Promise.race([limit.over, Promise.all([quietly(resolverProbe), quietly(cssProbes)])]);
  limit.end();
  // What the probes put on the page is off it again, and what they requested is known.
  await Promise.all([quietly(resolverProbe), quietly(cssProbes)]);
  return report();
}

/** The end of the probes: they are done, their time is over, or the run is stopped. */
class Limit {
  readonly over: Promise<void>;
  #reached = false;
  #timedOut = false;
  #end: () => void = () => undefined;

  constructor(ms: number, signal: AbortSignal | undefined) {
    this.over = new Promise((resolve) => {
      this.#end = resolve;
    });
    const end = () => this.end();
    const timer = setTimeout(() => {
      this.#timedOut = true;
      end();
    }, ms);
    signal?.addEventListener('abort', end, { once: true });
    void this.over.then(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
    });
  }

  get reached(): boolean {
    return this.#reached;
  }

  /** The time ran out: the probes neither ended nor were stopped before it did. */
  get timedOut(): boolean {
    return this.#timedOut;
  }

  end(): void {
    this.#reached = true;
    this.#end();
  }

  /** `promise`, or `fallback` when the probes end first. */
  race<T, F>(promise: Promise<T>, fallback: F): Promise<T | F> {
    return Promise.race([promise, this.over.then(() => fallback)]);
  }
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Resolves whether the element loaded. */
function loaded(element: HTMLElement): Promise<boolean> {
  return new Promise((resolve) => {
    element.addEventListener('load', () => resolve(true), { once: true });
    element.addEventListener('error', () => resolve(false), { once: true });
  });
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Has `element` request `url` when `start` is called. Resolves whether it loaded, `null` when the
 * probes end first. `requested` is called unless the page's Content Security Policy kept the
 * browser from requesting it.
 */
async function request(
  document: Document,
  url: string,
  element: HTMLElement,
  limit: Limit,
  start: () => void,
  requested: () => void,
): Promise<boolean | null> {
  const { host } = new URL(url);
  let blocked = false;
  const onViolation = (event: Event) => {
    try {
      blocked ||= new URL((event as SecurityPolicyViolationEvent).blockedURI).host === host;
    } catch {
      // Not a URL: another kind of violation.
    }
  };
  document.addEventListener('securitypolicyviolation', onViolation);
  try {
    const ended = loaded(element);
    start();
    const outcome = await limit.race(ended, null);
    if (outcome === false) await limit.race(pause(VIOLATION_MS), undefined);
    if (outcome || !blocked) requested();
    return outcome;
  } finally {
    document.removeEventListener('securitypolicyviolation', onViolation);
  }
}

/** The image is never part of the page: its host's look-up and its one request are the probe. */
async function loadResolverProbe(
  document: Document,
  url: string,
  limit: Limit,
  requested: () => void,
): Promise<void> {
  const image = document.createElement('img');
  const start = () => {
    image.referrerPolicy = 'no-referrer';
    image.src = url;
  };
  const outcome = await request(document, url, image, limit, start, requested);
  if (outcome === null) image.removeAttribute('src'); // cancels the request
}

/**
 * Keeps the probe markup out of sight, out of reach and out of the page's layout, also until its
 * own stylesheet has arrived. Set through the CSSOM, which no Content Security Policy blocks.
 */
const HIDDEN = [
  ['position', 'fixed'],
  ['left', '0'],
  ['top', '0'],
  ['width', '1px'],
  ['height', '1px'],
  ['margin', '0'],
  ['padding', '0'],
  ['border', '0'],
  ['overflow', 'hidden'],
  ['opacity', '0'],
  ['pointer-events', 'none'],
] as const;

function hiddenHost(document: Document): HTMLElement {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  // Nothing in it takes focus, a click or a place in the accessibility tree.
  host.setAttribute('inert', '');
  for (const [name, value] of HIDDEN) host.style.setProperty(name, value, 'important');
  return host;
}

/** What takes focus by itself, for browsers that do not know `inert`. */
const FOCUSABLE = 'a,button,input,select,textarea,iframe,[tabindex]';

/**
 * Links the stylesheet, with the markup it measures, until the loads that it triggers are over,
 * and takes both off the page again. When the limit takes them off first, it loads the cut URL.
 */
async function loadCssProbes(
  scope: object,
  document: Document,
  url: string,
  options: PlanProbeOptions,
  limit: Limit,
  requested: (url: string) => void,
  cutOff: () => void,
): Promise<void> {
  const html = await limit.race(Promise.resolve(options.cssProbeMarkup?.(url)), null);
  const Parser = readProp(scope, 'DOMParser') as typeof DOMParser | undefined;
  if (typeof html !== 'string' || typeof Parser !== 'function' || limit.reached) return;
  const parsed = new Parser().parseFromString(html, 'text/html');
  const host = hiddenHost(document);
  host.append(...[...parsed.body.childNodes].map((node) => document.importNode(node, true)));
  for (const element of host.querySelectorAll<HTMLElement>(FOCUSABLE)) element.tabIndex = -1;
  const frames = [...host.querySelectorAll('iframe')];
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  // Chromium and WebKit list what the stylesheet of another origin loads when it was asked for with
  // CORS, which the probe paths answer for every page. Firefox lists its fonts and no image, but
  // lists those of a sheet that the page makes. So in Firefox such a stylesheet only loads, before
  // the markup is on the page, and is turned off; the page and the probe frame adopt a copy of its
  // rules (below), which makes every load (`copiesRules`).
  const crossOrigin = new URL(url).origin !== readProp(readProp(scope, 'location'), 'origin');
  const copying = crossOrigin && copiesRules(scope);
  if (crossOrigin) link.crossOrigin = 'anonymous';
  for (const frame of crossOrigin ? frames : []) {
    if (copying) unlink(Parser, frame);
    else askWithCors(Parser, frame);
  }
  link.href = url;
  const framed = Promise.all(frames.map(loaded));

  const below = url.slice(0, url.lastIndexOf('/') + 1);
  let quietSince = Date.now();
  const listed = new Set<string>();
  const onLoad = (name: string) => {
    if (!name.startsWith(below) || name === url) return;
    requested(name);
    listed.add(name);
    quietSince = Date.now();
  };
  const watching = [watchLoads(scope, onLoad)];
  /** The families of the page's own fonts that the markup has before its stylesheet. */
  let pageFamilies: readonly string[] = [];
  const families = new Set<string>();
  const documents = () => [document, ...frames.map((frame) => readProp(frame, 'contentDocument'))];
  /**
   * Fonts count apart: WebKit does not list each of them, so no list tells that they are over. They
   * are told from the page's own by their family: Chromium makes new `FontFace` objects of all
   * rules when this stylesheet, which has fonts, comes before another one of the page.
   */
  const loadingFonts = () =>
    documents()
      .flatMap(fontsOf)
      .some(
        ({ status, family }) =>
          status === 'loading' && familyNames(String(family)).some((name) => families.has(name)),
      );
  /** Which types of image the browser takes in an image-set(). */
  let supported: TypeSupport | undefined;
  /** The limit took the probes off while their loads were not over. */
  let cut = false;
  /** Copies of the stylesheet's rules that documents adopted, each with its way off again. */
  const copies: (() => void)[] = [];
  let took = 0;
  try {
    const started = Date.now();
    const markup = () => {
      // Beside the body: no rule or layout of the page's own content counts it.
      document.documentElement.append(host);
      pageFamilies = familiesOf(scope, host);
    };
    const start = () => {
      (document.head ?? document.documentElement).append(link);
      if (!copying) markup();
    };
    if (!(await request(document, url, link, limit, start, () => requested(url)))) return;
    took = Date.now() - started;
    if (copying) {
      const sheet = link.sheet;
      if (sheet) sheet.disabled = true;
      markup();
      copies.push(...copyRules(scope, document, link));
      // Where the rules cannot be copied, the stylesheet applies after all.
      if (copies.length === 0 && sheet) sheet.disabled = false;
    }
    // The frame loads the stylesheet again (of the page's origin), in some engines only after the
    // page has it, or takes a copy of its rules (of another origin), and only its own Resource
    // Timing lists its loads: it is a `srcdoc` document of the page's origin. Its copy has no
    // font rule: it measures no font, and Firefox would load the fonts again.
    await limit.race(framed, undefined);
    if (copying) {
      for (const frame of frames) {
        const inner = readProp(frame, 'contentDocument') as Document | null | undefined;
        if (!inner) continue;
        const copy = copyRules(scope, inner, link, false);
        // Where the rules cannot be copied, the frame links the stylesheet after all.
        if (copy.length === 0) linkAgain(inner, url);
        copies.push(...copy);
      }
    }
    const images = imagesOf(scope, host, below);
    const imageSets = imageSetsOf(scope, host, below);
    for (const name of familiesOf(scope, host)) families.add(name);
    for (const name of pageFamilies) families.delete(name);
    for (const frame of frames) {
      const window = readProp(frame, 'contentWindow') as Window | null | undefined;
      if (!window) continue;
      watching.push(watchLoads(window, onLoad));
      images.push(...imagesOf(window, window.document, below));
      imageSets.push(...imageSetsOf(window, window.document, below));
      for (const name of familiesOf(window, window.document)) families.add(name);
    }
    // Told from memory while the loads run: no load leaves the page.
    supported = typeSupport(
      scope,
      document,
      imageSets.flatMap(({ candidates }) => candidates.flatMap(({ type }) => type ?? [])),
    );
    const types = supported;
    const seen = (urls: readonly string[]) => urls.some((image) => listed.has(image));
    const urlsOf = (set: ImageSet) => set.candidates.map(({ url }) => url);
    /** The image-set() backgrounds that load a candidate in this browser, and those that may. */
    const loading = () => imageSets.filter((set) => loads(set, types) === true);
    const maybe = () => imageSets.filter((set) => loads(set, types) === undefined);
    const quiet = Math.max(CSS_QUIET_MS, took * CSS_QUIET_ROUNDS);
    quietSince = Date.now();
    // Some load in every browser, so where it lists none, or leaves some of the images out, that
    // it is quiet says nothing: they get all the time there is.
    const over = () =>
      listed.size > 0 &&
      images.every((image) => listed.has(image)) &&
      loading().every((set) => seen(urlsOf(set))) &&
      !loadingFonts() &&
      Date.now() - quietSince >= quiet;
    while (!limit.reached && !over()) await pause(CSS_POLL_MS);
    // When the time ran out, the loads count as cut off unless what the browser lists of them is
    // over: every image the probes ask for listed, a candidate of every image-set() that loads one
    // here (one by resolution, or one of a type that the browser decodes), and no font of theirs
    // loading. That leaves out the images where it lists none of them, as Firefox does where the
    // rules could not be copied: such a page would otherwise always be cut, so one whose images
    // were cut off is not marked, and their probes still read false. Where an engine that lists
    // images has none, the background control is missing too, and the decoder reads none of its
    // probes anyway. An image-set() of types that the browser lacks loads nothing, and is left
    // out. One whose types it could not tell may load nothing: it was asked for with the other
    // backgrounds, and once they are all in, one more round trip of the stylesheet since the last
    // load lets it come.
    const settled = () => {
      const observed = seen(images) || imageSets.some((set) => seen(urlsOf(set)));
      const unsure = maybe().some((set) => !seen(urlsOf(set)));
      return (
        listed.size > 0 &&
        (!observed ||
          (images.every((image) => listed.has(image)) &&
            loading().every((set) => seen(urlsOf(set))) &&
            (!unsure || Date.now() - quietSince >= took))) &&
        !loadingFonts()
      );
    };
    cut = limit.timedOut && !settled();
  } finally {
    for (const stop of watching) stop();
    for (const remove of copies) remove();
    link.remove();
    host.remove();
    supported?.remove();
  }
  // After the probes are off the page, which ends the loads still under way and frees the
  // connections they held. The payload waits for it: once the payload uses the nonce up, the
  // probe server takes no more of its loads.
  if (cut && !options.signal?.aborted) {
    cutOff();
    const marker = below + CSS_CUT_OFF_PATH;
    const ms = Math.min(CSS_CUT_MAX_MS, Math.max(CSS_CUT_MIN_MS, took * CSS_QUIET_ROUNDS));
    const image = document.createElement('img');
    const start = () => {
      image.referrerPolicy = 'no-referrer';
      image.src = marker;
    };
    const within = new Limit(ms, options.signal);
    try {
      const outcome = await request(document, marker, image, within, start, () =>
        requested(marker),
      );
      if (outcome === null) image.removeAttribute('src'); // cancels the request
    } finally {
      within.end();
    }
  }
}

/** The catalog version in a probe stylesheet's path (`…/<version>/s.css`), if it has one. */
function catalogVersionOf(url: string): number | undefined {
  const match = /\/(\d{1,5})\/s\.css$/.exec(new URL(url).pathname);
  const version = match ? Number(match[1]) : 0;
  return version >= 1 && version <= 65535 ? version : undefined;
}

/** `CSSRule.FONT_FACE_RULE`. */
const FONT_FACE_RULE = 5;

/**
 * Adopts in `document` (the page's or a probe frame's) a sheet of its own with the rules of the
 * probe stylesheet that the page links. A url() reads as absolute, since not every engine takes the
 * sheet's `baseURL`. Gives what takes it off again, or nothing where the browser has no
 * constructable sheet or does not let the rules be read.
 */
function copyRules(
  scope: object,
  document: Document,
  linked: HTMLLinkElement,
  fonts = true,
): (() => void)[] {
  try {
    const url = linked.href;
    const view = readProp(document, 'defaultView') ?? scope;
    const Sheet = readProp(view, 'CSSStyleSheet') as typeof CSSStyleSheet | undefined;
    if (typeof Sheet !== 'function') return [];
    const rules = [...(linked.sheet?.cssRules ?? [])].filter(
      (rule) => fonts || rule.type !== FONT_FACE_RULE,
    );
    if (rules.length === 0) return [];
    const absolute = (text: string) =>
      text.replace(
        /url\(\s*(["']?)([^"')]+)\1\s*\)/g,
        (_all, _quote: string, href: string) => `url("${new URL(href, url).href}")`,
      );
    const sheet = new Sheet();
    sheet.replaceSync(rules.map((rule) => absolute(rule.cssText)).join('\n'));
    const adopted = document.adoptedStyleSheets;
    document.adoptedStyleSheets = [...adopted, sheet];
    return [
      () => {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter((one) => one !== sheet);
      },
    ];
  } catch {
    return [];
  }
}

/**
 * Whether the probes of a stylesheet of another origin load from copies of its rules: in Gecko,
 * which lists no image of such a stylesheet and lists those of a sheet that the page makes.
 * Chromium and WebKit list them, and link it as it is: WebKit, on a device whose CPU is short,
 * lost more of the loads to the limit with the copies, which come one step after the other (the
 * stylesheet, then the markup and the page's copy, then the frame and its copy) where a linked
 * stylesheet and its markup go on the page at once.
 *
 * Told by a property that only Gecko takes (`-moz-appearance`), not by the user agent string,
 * which pages, extensions and privacy settings rewrite. The behaviour itself shows only once the
 * loads have run: telling it then would ask for every image again. A browser that the test
 * places wrongly gets the other way, which loads every probe as well; only the listing differs.
 */
function copiesRules(scope: object): boolean {
  try {
    const css = readProp(scope, 'CSS') as typeof CSS | undefined;
    return css?.supports?.('-moz-appearance', 'none') === true;
  } catch {
    return false;
  }
}

/** Has the stylesheet that the document of a probe frame links asked for with CORS. */
function askWithCors(Parser: typeof DOMParser, frame: HTMLIFrameElement): void {
  const inner = new Parser().parseFromString(frame.srcdoc, 'text/html');
  for (const link of inner.querySelectorAll('link')) link.crossOrigin = 'anonymous';
  frame.srcdoc = `<!doctype html>${inner.documentElement.outerHTML}`;
}

/** Takes the stylesheet out of the document of a probe frame. */
function unlink(Parser: typeof DOMParser, frame: HTMLIFrameElement): void {
  const inner = new Parser().parseFromString(frame.srcdoc, 'text/html');
  for (const link of inner.querySelectorAll('link')) link.remove();
  frame.srcdoc = `<!doctype html>${inner.documentElement.outerHTML}`;
}

/** Links the probe stylesheet in the document of a probe frame, asked for with CORS. */
function linkAgain(document: Document, url: string): void {
  try {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.crossOrigin = 'anonymous';
    link.href = url;
    (document.head ?? document.documentElement).append(link);
  } catch {
    // A document that takes no element: the frame's probes do not load.
  }
}

/** The styles of the elements of a page or of a part of it. */
function stylesOf(window: object, root: ParentNode | undefined): CSSStyleDeclaration[] {
  const styleOf = readProp(window, 'getComputedStyle');
  if (typeof styleOf !== 'function' || !root) return [];
  return [...root.querySelectorAll('*')].map((element) =>
    (styleOf as typeof getComputedStyle).call(window, element),
  );
}

/** The images below a path that they show. */
function imagesOf(window: object, root: ParentNode | undefined, below: string): string[] {
  return stylesOf(window, root).flatMap(({ backgroundImage }) => {
    // Of an image-set() the browser loads one that it does not tell.
    const image = /^url\((["']?)(.*)\1\)$/.exec(backgroundImage)?.[2];
    return image?.startsWith(below) ? [image] : [];
  });
}

/** An image-set() background of a probe: its candidates below the probes' path. */
interface ImageSet {
  readonly candidates: readonly { readonly url: string; readonly type?: string }[];
}

/** The image-set() backgrounds of the probes. */
function imageSetsOf(window: object, root: ParentNode | undefined, below: string): ImageSet[] {
  return stylesOf(window, root).flatMap(({ backgroundImage }) => {
    const value = backgroundImage ?? '';
    if (!/image-set\(/i.test(value)) return [];
    const urls = [...value.matchAll(/url\((["']?)(.*?)\1\)/g)];
    const candidates = urls
      .map((match, at) => {
        // What follows a candidate's URL up to the next one: its resolution and type.
        const rest = value.slice((match.index ?? 0) + match[0].length, urls[at + 1]?.index);
        const type = /\btype\((["'])(.*?)\1\)/i.exec(rest)?.[2]?.toLowerCase();
        return { url: match[2] ?? '', ...(type === undefined ? {} : { type }) };
      })
      .filter(({ url }) => url.startsWith(below));
    return candidates.length === 0 ? [] : [{ candidates }];
  });
}

/**
 * Whether an image-set() loads a candidate in this browser: one without a type, or of a type that
 * it decodes, always does; one with only types that it lacks never does. `undefined` where that
 * is not known (yet).
 */
function loads(set: ImageSet, supported: TypeSupport): boolean | undefined {
  const known = set.candidates.map(({ type }) => (type === undefined ? true : supported.get(type)));
  if (known.includes(true)) return true;
  return known.every((has) => has === false) ? false : undefined;
}

interface TypeSupport {
  /** Whether the browser takes `type` in an image-set(), or `undefined` while that is not known. */
  get(type: string): boolean | undefined;
  /** Takes what tells it off the page. */
  remove(): void;
}

/**
 * Whether the browser takes each of the types that has a sample in an image-set(), filled in as it
 * finds out. CSS itself tells, where it shows an image as an element's `content`: an image-set()
 * of the sample and a PNG of another width shows the sample where CSS takes its type
 * (`typeChoice`). Where that shows nothing (no such `content`, or a policy of the page against
 * `data:` images), the browser takes a type that it decodes (`createImageBitmap` of a `Blob`).
 * Without either, or for a type without a sample, it stays unknown.
 */
function typeSupport(scope: object, document: Document, types: readonly string[]): TypeSupport {
  const decoded = new Map<string, boolean>();
  const shown = new Map<string, HTMLElement>();
  const host = hiddenHost(document);
  const decode = readProp(scope, 'createImageBitmap') as
    | ((image: Blob) => Promise<ImageBitmap>)
    | undefined;
  const Blob = readProp(scope, 'Blob') as typeof globalThis.Blob | undefined;
  const atob = readProp(scope, 'atob') as typeof globalThis.atob | undefined;
  const decodes =
    typeof decode === 'function' && typeof Blob === 'function' && typeof atob === 'function';
  /** An element of the host at the size of the image that `content` shows. */
  const showing = (content: string) => {
    const element = document.createElement('nunchi-type');
    for (const [name, value] of AT_IMAGE_SIZE) element.style.setProperty(name, value, 'important');
    element.style.setProperty('content', content, 'important');
    host.append(element);
    return element;
  };
  for (const type of new Set(types)) {
    const sample = TYPE_SAMPLES[type];
    const content = typeChoice(type);
    if (sample === undefined || content === undefined) continue;
    shown.set(type, showing(content));
    if (!decodes) continue;
    try {
      const bytes = Uint8Array.from(atob(sample), (char) => char.charCodeAt(0));
      decode.call(scope, new Blob([bytes], { type })).then(
        (bitmap) => {
          bitmap.close?.();
          decoded.set(type, true);
        },
        () => decoded.set(type, false),
      );
    } catch {
      // Unknown, as without the API.
    }
  }
  const reference = shown.size > 0 ? showing(TYPE_REFERENCE) : undefined;
  if (shown.size > 0) document.documentElement.append(host);
  /**
   * Whether CSS showed the sample, or the PNG; `undefined` while it shows neither or the reference
   * shows nothing. The sample is a third or 8 thirds as wide as the PNG, at any scale.
   */
  const chosen = (type: string): boolean | undefined => {
    const png = widthOf(reference);
    const width = widthOf(shown.get(type));
    if (!(png > 0 && width > 0)) return undefined;
    return Math.abs(width - png) > png / 3;
  };
  return {
    get: (type) => chosen(type) ?? decoded.get(type),
    remove: () => host.remove(),
  };
}

/** The width of an element on the screen, 0 where it cannot be measured. */
function widthOf(element: HTMLElement | undefined): number {
  const measure = readProp(element, 'getBoundingClientRect') as
    | (() => { width: number })
    | undefined;
  if (typeof measure !== 'function') return 0;
  const width = Number(measure.call(element).width);
  return Number.isFinite(width) ? width : 0;
}

/** The font families that they ask for. */
function familiesOf(window: object, root: ParentNode | undefined): string[] {
  return stylesOf(window, root).flatMap(({ fontFamily }) => familyNames(fontFamily ?? ''));
}

/** The fonts of a document, those of its stylesheets included. */
function fontsOf(document: unknown): FontFace[] {
  const fonts: FontFace[] = [];
  const set = readProp(document, 'fonts') as FontFaceSet | undefined;
  set?.forEach?.((font) => {
    fonts.push(font);
  });
  return fonts;
}

/**
 * Calls `onLoad` with the URL of every load that has ended or ends in a window. An observer sees
 * them also when the page's Resource Timing buffer is full.
 */
function watchLoads(window: object, onLoad: (url: string) => void): () => void {
  const Observer = readProp(window, 'PerformanceObserver') as
    | typeof PerformanceObserver
    | undefined;
  const take = (entries: readonly PerformanceEntry[]) => {
    for (const entry of entries) onLoad(entry.name);
  };
  if (typeof Observer !== 'function') return () => undefined;
  try {
    const observer = new Observer((list) => take(list.getEntries()));
    observer.observe({ type: 'resource', buffered: true });
    return () => {
      take(observer.takeRecords());
      observer.disconnect();
    };
  } catch {
    return () => undefined;
  }
}
