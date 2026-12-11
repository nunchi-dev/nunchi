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

/** The probes hold the payload back no longer than this. */
export const PROBE_LIMIT_MS = 3000;
/** The stylesheet's loads count as over once none has ended for this long. */
const CSS_QUIET_MS = 400;
const CSS_POLL_MS = 50;

/**
 * Given the URL of a plan's CSS probe stylesheet, the markup that the stylesheet measures, with
 * that URL in place (`embedMarkup` of `@nunchi/css-probes`); `null` without markup of its version.
 */
export type CssProbeMarkup = (stylesheetUrl: string) => string | null | Promise<string | null>;

export interface PlanProbeOptions {
  readonly scope: object;
  readonly probes: ProbeParameters | undefined;
  /** The absolute URL that the plan was asked for at. */
  readonly planUrl: string;
  readonly cssProbeMarkup?: CssProbeMarkup | undefined;
  /** Once it aborts, no probe starts, and the CSS probes are taken off the page. */
  readonly signal?: AbortSignal | undefined;
  readonly limitMs?: number;
}

/**
 * The collectors of a run whose plan has `probes`: `media.ice` gathers with the plan's STUN and
 * TURN servers, which are passed on unchanged. The list gains no collector.
 */
export function withIceServers(
  collectors: readonly Collector[],
  probes: ProbeParameters | undefined,
): readonly Collector[] {
  const servers: unknown = probes?.iceServers;
  if (!Array.isArray(servers) || servers.length === 0) return collectors;
  return collectors.map((collector) =>
    collector.id === 'media.ice'
      ? createIceCollector({ iceServers: servers as readonly RTCIceServer[] })
      : collector,
  );
}

/**
 * Runs the resolver and CSS probes of a plan. Resolves once they have ended, at the latest after
 * `PROBE_LIMIT_MS` or when the run is stopped; never rejects. A probe that fails leaves its value
 * out of the evidence, and the run goes on.
 */
export async function runPlanProbes(options: PlanProbeOptions): Promise<void> {
  const { scope, probes, signal } = options;
  const document = readProp(scope, 'document') as Document | undefined;
  if (!probes || !document || signal?.aborted) return;
  const { resolverProbeUrl, cssProbeStylesheetUrl } = probes;
  const resolver =
    typeof resolverProbeUrl === 'string' && isHttps(resolverProbeUrl) ? resolverProbeUrl : null;
  const stylesheet =
    typeof cssProbeStylesheetUrl === 'string' && options.cssProbeMarkup
      ? resolveCssProbeStylesheet(cssProbeStylesheetUrl, options.planUrl)
      : null;
  if (!resolver && !stylesheet) return;

  let finish: () => void = () => undefined;
  let finished = false;
  const over = new Promise<void>((resolve) => {
    finish = () => {
      finished = true;
      resolve();
    };
  });
  const timer = setTimeout(finish, options.limitMs ?? PROBE_LIMIT_MS);
  signal?.addEventListener('abort', finish, { once: true });
  const limit: Limit = { over, reached: () => finished };
  const quietly = (probe: Promise<void> | null) => probe?.catch(() => undefined);
  try {
    await Promise.race([
      over,
      Promise.all([
        quietly(resolver ? loadResolverProbe(document, resolver) : null),
        quietly(stylesheet ? loadCssProbes(scope, document, stylesheet, options, limit) : null),
      ]),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    finish();
  }
}

/** The end of the probes: their time is over, or the run is stopped. */
interface Limit {
  readonly over: Promise<void>;
  reached(): boolean;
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

/** The image is never part of the page: its host's look-up and its one request are the probe. */
async function loadResolverProbe(document: Document, url: string): Promise<void> {
  const image = document.createElement('img');
  const ended = loaded(image);
  image.referrerPolicy = 'no-referrer';
  image.src = url;
  await ended;
}

/**
 * Links the stylesheet, with the markup it measures, until the loads that it triggers are over,
 * and takes both off the page again.
 */
async function loadCssProbes(
  scope: object,
  document: Document,
  url: string,
  options: PlanProbeOptions,
  limit: Limit,
): Promise<void> {
  const html = await options.cssProbeMarkup?.(url);
  const Parser = readProp(scope, 'DOMParser') as typeof DOMParser | undefined;
  if (typeof html !== 'string' || typeof Parser !== 'function' || limit.reached()) return;
  const parsed = new Parser().parseFromString(html, 'text/html');
  const nodes = [...parsed.body.childNodes].map((node) => document.importNode(node, true));
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = url;
  const linked = loaded(link);
  try {
    (document.head ?? document.documentElement).append(link);
    document.body.append(...nodes);
    if (!(await Promise.race([linked, limit.over.then(() => false)]))) return;
    const below = url.slice(0, url.lastIndexOf('/') + 1);
    const frames = nodes.flatMap((node) =>
      'querySelectorAll' in node ? [...(node as Element).querySelectorAll('iframe')] : [],
    );
    let seen = 0;
    let quietSince = Date.now();
    while (!limit.reached() && Date.now() - quietSince < CSS_QUIET_MS) {
      await new Promise((resolve) => setTimeout(resolve, CSS_POLL_MS));
      const ended = endedLoads(scope, frames, below);
      if (ended === seen) continue;
      seen = ended;
      quietSince = Date.now();
    }
  } finally {
    link.remove();
    for (const node of nodes) node.parentNode?.removeChild(node);
  }
}

/**
 * How many loads below `prefix` have ended, those of the markup's scroll bar frame included: it is
 * a `srcdoc` document of the page's origin, and only its own Resource Timing lists them.
 */
function endedLoads(scope: object, frames: readonly HTMLIFrameElement[], prefix: string): number {
  let count = 0;
  for (const window of [scope, ...frames.map((frame) => frame.contentWindow)]) {
    try {
      const timing = readProp(window, 'performance') as Performance | undefined;
      for (const entry of timing?.getEntriesByType('resource') ?? []) {
        if (entry.name.startsWith(prefix)) count += 1;
      }
    } catch {
      // A frame that did not load.
    }
  }
  return count;
}
