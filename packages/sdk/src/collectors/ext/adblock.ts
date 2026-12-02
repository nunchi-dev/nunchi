import { attempt, delay, documentOf, removeQuietly } from '../../core/probe.js';
import { readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/**
 * Bait elements matched by common cosmetic filters, grouped by the list that hides them. A bait
 * that ends up hidden (display none, zero size) reveals an active blocker and hints at its lists.
 */
const BAITS: ReadonlyArray<readonly [string, string, string]> = [
  ['easylist', 'id', 'ad_banner'],
  ['easylist', 'class', 'adsbygoogle'],
  ['easylist', 'class', 'ad-banner'],
  ['easylist', 'class', 'banner_ad'],
  ['easylist', 'class', 'textads'],
  ['easylist', 'class', 'pub_300x250'],
  ['easylist', 'class', 'ad-placement'],
  ['easylist', 'id', 'carbonads'],
  ['easyprivacy', 'class', 'cookie-banner'],
  ['fanboy-annoyance', 'class', 'newsletter-popup'],
  ['ublock', 'id', 'sponsored-content'],
  ['adguard', 'class', 'adfox-banner'],
  ['korean', 'class', 'naver_ad'],
  ['korean', 'id', 'daum_ad'],
];

const SETTLE_MS = 120;

export interface BaitResult {
  readonly list: string;
  readonly selector: string;
  readonly hidden: boolean;
}

/** Raw ad-blocker traces (registry: ext.adblock, catalog E1). */
export interface AdblockRaw {
  readonly baits: BaitResult[];
  readonly hiddenCount: number;
}

export const adblockCollector: Collector<AdblockRaw> = {
  id: 'ext.adblock',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window'],
  timeoutMs: 1000,
  params: {
    baits: BAITS.map(([list, kind, name]) => `${list}:${kind === 'id' ? '#' : '.'}${name}`),
    settleMs: SETTLE_MS,
  },
  supports: (env) => documentOf(env.global) !== null,
  async collect({ env, signal }) {
    const document = documentOf(env.global) as Document;
    const getComputedStyle = readProp(env.global, 'getComputedStyle') as (
      e: Element,
    ) => CSSStyleDeclaration;
    // Not visibility:hidden: cosmetic filters set display:none on the baits themselves.
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:absolute;left:-10000px;top:0;width:400px;pointer-events:none';
    const elements = BAITS.map(([list, kind, name]) => {
      const bait = document.createElement('div');
      bait.setAttribute(kind, name);
      bait.style.cssText = 'width:300px;height:250px';
      bait.innerHTML = '&nbsp;';
      host.appendChild(bait);
      return { list, selector: `${kind === 'id' ? '#' : '.'}${name}`, bait };
    });
    (document.body ?? document.documentElement).appendChild(host);
    try {
      await delay(SETTLE_MS, signal); // filters that react to DOM mutations need a moment
      const baits = elements.map(({ list, selector, bait }): BaitResult => {
        const style = attempt(() => getComputedStyle.call(env.global, bait));
        const hidden =
          bait.offsetHeight === 0 ||
          bait.offsetParent === null ||
          (style.ok && (style.value.display === 'none' || style.value.visibility === 'hidden'));
        return { list, selector, hidden };
      });
      return { baits, hiddenCount: baits.filter((b) => b.hidden).length };
    } finally {
      removeQuietly(host);
    }
  },
};
