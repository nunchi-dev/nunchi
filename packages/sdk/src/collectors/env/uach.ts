import { encodeJs, errorOf, type JsValue, settle } from '../../core/probe.js';
import { asBoolean, asString, readProp } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

export interface BrandVersion {
  readonly brand: string | null;
  readonly version: string | null;
}

/**
 * Raw User-Agent Client Hints (registry: env.uach, catalog B2; shape from W9 contract §2).
 * `getHighEntropyValues` is called twice: once with exactly FingerprintJS's four hints, so that
 * call stays identical to the library's, and once with the further hints. Both answers are kept
 * as returned (members the browser omits stay omitted).
 */
export interface UachRaw {
  /** Low-entropy brands in the reported order (GREASE included); `null` without userAgentData. */
  readonly brands: BrandVersion[] | null;
  readonly mobile: boolean | null;
  readonly platform: string | null;
  /** Answer to `getHighEntropyValues(params.hints)` as jsvalue; `null` when missing or rejected. */
  readonly highEntropy: JsValue;
  readonly highEntropyError: SignalError | null;
  /** Answer to `getHighEntropyValues(params.extraHints)` as jsvalue. */
  readonly highEntropyExtra: JsValue;
  readonly highEntropyExtraError: SignalError | null;
}

const HINTS = ['architecture', 'bitness', 'model', 'platformVersion'] as const;
const EXTRA_HINTS = ['fullVersionList', 'wow64', 'formFactors'] as const;

function brandList(value: unknown): BrandVersion[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((entry) => ({
    brand: asString(readProp(entry, 'brand')),
    version: asString(readProp(entry, 'version')),
  }));
}

export const uachCollector: Collector<UachRaw> = {
  id: 'env.uach',
  version: 2,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  requires: { secureContext: true },
  timeoutMs: 1000,
  params: { hints: [...HINTS], extraHints: [...EXTRA_HINTS] },
  async collect({ env }) {
    const data = readProp(readProp(env.global, 'navigator'), 'userAgentData');
    const getHigh = readProp(data, 'getHighEntropyValues');
    const ask = async (hints: readonly string[]) =>
      typeof getHigh === 'function'
        ? settle(
            (getHigh as (h: string[]) => Promise<unknown>).call(data, [...hints]),
            800,
            'getHighEntropyValues',
          )
        : null;
    const [high, extra] = await Promise.all([ask(HINTS), ask(EXTRA_HINTS)]);
    return {
      brands: data ? brandList(readProp(data, 'brands')) : null,
      mobile: data ? asBoolean(readProp(data, 'mobile')) : null,
      platform: data ? asString(readProp(data, 'platform')) : null,
      highEntropy: high?.ok ? encodeJs(high.value) : null,
      highEntropyError: high ? errorOf(high) : null,
      highEntropyExtra: extra?.ok ? encodeJs(extra.value) : null,
      highEntropyExtraError: extra ? errorOf(extra) : null,
    };
  },
};
