import { attempt, documentOf } from '../../core/probe.js';
import { hasOwn } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/** DOM traces extensions are known to inject: [extension, CSS selector]. */
const SELECTORS: ReadonlyArray<readonly [string, string]> = [
  ['grammarly', 'grammarly-desktop-integration, [data-grammarly-shadow-root], grammarly-extension'],
  ['lastpass', '[data-lastpass-icon-root], [data-lastpass-root]'],
  ['1password', 'com-1password-button, [data-1p-ignore], com-1password-notification'],
  ['dashlane', '[data-dashlane-rid], [data-dashlanecreated]'],
  ['bitwarden', '[data-bwautofill], bit-inline-menu'],
  ['honey', '[id^="honey"], [class*="honey-"]'],
  ['google-translate', '.skiptranslate, #goog-gt-tt'],
  ['dark-reader', 'style.darkreader, meta[name="darkreader"]'],
  ['metamask', 'metamask-notification'],
  ['loom', '#loom-companion-mv3, loom-container'],
];

/** Globals some extensions and developer tools define in the page. */
const GLOBALS = [
  'ethereum',
  'solana',
  'phantom',
  'web3',
  '__REACT_DEVTOOLS_GLOBAL_HOOK__',
  '__VUE_DEVTOOLS_GLOBAL_HOOK__',
  '__REDUX_DEVTOOLS_EXTENSION__',
  '__APOLLO_DEVTOOLS_GLOBAL_HOOK__',
  '__grammarly',
  '__lastpass',
] as const;

const EXTENSION_URL = /^(chrome|moz|safari-web|ms-browser)-extension:\/\/[^/]+/;

/**
 * Raw extension traces (registry: ext.dom-traces, catalog E2). T4 research: runs only in research
 * mode. web_accessible_resources probing is not performed: it needs a list of extension ids and
 * makes failing requests the console reports.
 */
export interface DomTracesRaw {
  /** Extensions whose selectors matched an element. */
  readonly matched: string[];
  /** Globals from params.globals that exist. */
  readonly globals: string[];
  /** Attribute names on <html> and <body> (extensions often add their own). */
  readonly htmlAttributes: string[];
  readonly bodyAttributes: string[];
  /** Extension origins of scripts, styles and frames in the page (scheme and id). */
  readonly extensionOrigins: string[];
  /** Elements under <body> that host a shadow root (injected widgets often do). */
  readonly shadowHosts: number;
}

export const domTracesCollector: Collector<DomTracesRaw> = {
  id: 'ext.dom-traces',
  version: 1,
  tier: 'T4',
  stability: 'M',
  cost: 'medium',
  contexts: ['window'],
  timeoutMs: 2000,
  params: { selectors: SELECTORS.map(([name]) => name), globals: [...GLOBALS] },
  supports: (env) => documentOf(env.global) !== null,
  async collect({ env }) {
    const document = documentOf(env.global) as Document;
    const matched = SELECTORS.filter(([, selector]) => {
      const result = attempt(() => document.querySelector(selector) !== null);
      return result.ok && result.value;
    }).map(([name]) => name);
    const globals = GLOBALS.filter((name) => {
      const result = attempt(() => hasOwn(env.global, name));
      return result.ok && result.value;
    });
    const origins = new Set<string>();
    for (const element of document.querySelectorAll(
      'script[src], link[href], iframe[src], img[src]',
    )) {
      const url = element.getAttribute('src') ?? element.getAttribute('href') ?? '';
      const match = EXTENSION_URL.exec(url);
      if (match) origins.add(match[0]);
    }
    let shadowHosts = 0;
    for (const element of document.body?.querySelectorAll('*') ?? []) {
      if ((element as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot) shadowHosts += 1;
    }
    const names = (element: Element | null | undefined) =>
      element ? [...element.attributes].map((attribute) => attribute.name) : [];
    return {
      matched,
      globals,
      htmlAttributes: names(document.documentElement),
      bodyAttributes: names(document.body),
      extensionOrigins: [...origins].sort(),
      shadowHosts,
    };
  },
};
