import { asBoolean, asString, listOf, readProp, stringArray } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/**
 * Raw `navigator` values (registry: env.navigator, catalog B1), exactly as exposed.
 * `null` means the property is absent in this context, which is itself informative
 * (e.g. `oscpu` exists only in Firefox, `plugins` is missing in workers).
 */
export interface NavigatorRaw {
  readonly userAgent: string | null;
  readonly appVersion: string | null;
  readonly platform: string | null;
  readonly vendor: string | null;
  readonly vendorSub: string | null;
  readonly product: string | null;
  readonly productSub: string | null;
  readonly oscpu: string | null;
  readonly language: string | null;
  readonly languages: string[] | null;
  readonly cookieEnabled: boolean | null;
  readonly doNotTrack: string | null;
  readonly globalPrivacyControl: boolean | null;
  readonly webdriver: boolean | null;
  readonly pdfViewerEnabled: boolean | null;
  readonly plugins: string[] | null;
  readonly mimeTypes: string[] | null;
  readonly onLine: boolean | null;
}

export const navigatorCollector: Collector<NavigatorRaw> = {
  id: 'env.navigator',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 250,
  phase: 't0',
  async collect({ env }) {
    const nav = readProp(env.global, 'navigator');
    if (nav === undefined || nav === null) {
      throw new Error('navigator is not available in this context');
    }
    const text = (key: string) => asString(readProp(nav, key));
    const flag = (key: string) => asBoolean(readProp(nav, key));
    return {
      userAgent: text('userAgent'),
      appVersion: text('appVersion'),
      platform: text('platform'),
      vendor: text('vendor'),
      vendorSub: text('vendorSub'),
      product: text('product'),
      productSub: text('productSub'),
      oscpu: text('oscpu'),
      language: text('language'),
      languages: stringArray(readProp(nav, 'languages')),
      cookieEnabled: flag('cookieEnabled'),
      doNotTrack: text('doNotTrack'),
      globalPrivacyControl: flag('globalPrivacyControl'),
      webdriver: flag('webdriver'),
      pdfViewerEnabled: flag('pdfViewerEnabled'),
      plugins: listOf(readProp(nav, 'plugins'), 'name'),
      mimeTypes: listOf(readProp(nav, 'mimeTypes'), 'type'),
      onLine: flag('onLine'),
    };
  },
};
