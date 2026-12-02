import { errorOf, settle } from '../../core/probe.js';
import { asBoolean, asString, readProp, stringArray } from '../../core/read.js';
import type { Collector, SignalError } from '../../core/types.js';

export interface BrandVersion {
  readonly brand: string | null;
  readonly version: string | null;
}

/**
 * Raw User-Agent Client Hints (registry: env.uach, catalog B2). Low-entropy values come from
 * `navigator.userAgentData`; the high-entropy hints from `getHighEntropyValues(params.hints)`,
 * each `null` when the browser did not return it.
 */
export interface UachRaw {
  /** Brands in the reported order (GREASE brands included). */
  readonly brands: BrandVersion[] | null;
  readonly mobile: boolean | null;
  readonly platform: string | null;
  readonly architecture: string | null;
  readonly bitness: string | null;
  readonly model: string | null;
  readonly platformVersion: string | null;
  readonly fullVersionList: BrandVersion[] | null;
  readonly wow64: boolean | null;
  readonly formFactors: string[] | null;
  readonly highEntropyError: SignalError | null;
}

const HINTS = [
  'architecture',
  'bitness',
  'model',
  'platformVersion',
  'fullVersionList',
  'wow64',
  'formFactors',
] as const;

function brandList(value: unknown): BrandVersion[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((entry) => ({
    brand: asString(readProp(entry, 'brand')),
    version: asString(readProp(entry, 'version')),
  }));
}

export const uachCollector: Collector<UachRaw> = {
  id: 'env.uach',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  requires: { secureContext: true },
  timeoutMs: 1000,
  params: { hints: [...HINTS] },
  supports: (env) => readProp(readProp(env.global, 'navigator'), 'userAgentData') !== undefined,
  async collect({ env }) {
    const data = readProp(readProp(env.global, 'navigator'), 'userAgentData');
    const getHigh = readProp(data, 'getHighEntropyValues');
    const high =
      typeof getHigh === 'function'
        ? await settle(
            (getHigh as (hints: string[]) => Promise<Record<string, unknown>>).call(data, [
              ...HINTS,
            ]),
            800,
            'getHighEntropyValues',
          )
        : null;
    const values = high?.ok ? high.value : undefined;
    return {
      brands: brandList(readProp(data, 'brands')),
      mobile: asBoolean(readProp(data, 'mobile')),
      platform: asString(readProp(data, 'platform')),
      architecture: asString(readProp(values, 'architecture')),
      bitness: asString(readProp(values, 'bitness')),
      model: asString(readProp(values, 'model')),
      platformVersion: asString(readProp(values, 'platformVersion')),
      fullVersionList: brandList(readProp(values, 'fullVersionList')),
      wow64: asBoolean(readProp(values, 'wow64')),
      formFactors: stringArray(readProp(values, 'formFactors')),
      highEntropyError: high ? errorOf(high) : null,
    };
  },
};
