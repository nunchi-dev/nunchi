import { attempt } from '../../core/probe.js';
import { asBoolean, asNumber, asString, listOf, readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

export interface PluginMimeTypeRaw {
  readonly type: string | null;
  readonly suffixes: string | null;
  readonly description: string | null;
}

export interface PluginRaw {
  readonly name: string | null;
  readonly filename: string | null;
  readonly description: string | null;
  readonly mimeTypes: PluginMimeTypeRaw[];
}

/**
 * Raw `navigator` values (registry: env.navigator, catalog B1), exactly as exposed. `null` means
 * the property is absent here, which is itself informative (`oscpu` exists only in Firefox,
 * `plugins` is missing in workers). Fields follow W9 contract §2 (FingerprintJS, ThumbmarkJS and
 * ClientJS read them).
 */
export interface NavigatorRaw {
  readonly userAgent: string | null;
  readonly appVersion: string | null;
  readonly platform: string | null;
  readonly vendor: string | null;
  readonly vendorSub: string | null;
  readonly product: string | null;
  readonly productSub: string | null;
  /** `navigator.javaEnabled()`; `null` when the method is missing. */
  readonly javaEnabled: boolean | null;
  readonly language: string | null;
  /** As returned: an array (copied), a string in legacy browsers, or `null`. */
  readonly languages: string[] | string | null;
  readonly userLanguage: string | null;
  readonly browserLanguage: string | null;
  readonly systemLanguage: string | null;
  readonly oscpu: string | null;
  readonly cpuClass: string | null;
  readonly cookieEnabled: boolean | null;
  readonly pdfViewerEnabled: boolean | null;
  readonly doNotTrack: string | null;
  readonly globalPrivacyControl: boolean | null;
  readonly webdriver: boolean | null;
  /** One entry per `navigator.plugins[i]` in order; a falsy entry is `null`. */
  readonly plugins: Array<PluginRaw | null> | null;
  /** `navigator.mimeTypes[i].type` in order. */
  readonly mimeTypes: string[] | null;
  readonly onLine: boolean | null;
}

function plugins(navigator: unknown): Array<PluginRaw | null> | null {
  const list = readProp(navigator, 'plugins');
  if (!list) return null;
  const length = asNumber(readProp(list, 'length')) ?? 0;
  return Array.from({ length }, (_, i): PluginRaw | null => {
    const plugin = readProp(list, String(i));
    if (!plugin) return null;
    const mimeCount = asNumber(readProp(plugin, 'length')) ?? 0;
    return {
      name: asString(readProp(plugin, 'name')),
      filename: asString(readProp(plugin, 'filename')),
      description: asString(readProp(plugin, 'description')),
      mimeTypes: Array.from({ length: mimeCount }, (_, j) => {
        const mime = readProp(plugin, String(j));
        return {
          type: asString(readProp(mime, 'type')),
          suffixes: asString(readProp(mime, 'suffixes')),
          description: asString(readProp(mime, 'description')),
        };
      }),
    };
  });
}

function languages(navigator: unknown): string[] | string | null {
  const value = readProp(navigator, 'languages');
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return typeof value === 'string' ? value : null;
}

export const navigatorCollector: Collector<NavigatorRaw> = {
  id: 'env.navigator',
  version: 2,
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
    const javaEnabled = readProp(nav, 'javaEnabled');
    const java =
      typeof javaEnabled === 'function'
        ? attempt(() => (javaEnabled as () => unknown).call(nav))
        : null;
    return {
      userAgent: text('userAgent'),
      appVersion: text('appVersion'),
      platform: text('platform'),
      vendor: text('vendor'),
      vendorSub: text('vendorSub'),
      product: text('product'),
      productSub: text('productSub'),
      javaEnabled: java?.ok ? asBoolean(java.value) : null,
      language: text('language'),
      languages: languages(nav),
      userLanguage: text('userLanguage'),
      browserLanguage: text('browserLanguage'),
      systemLanguage: text('systemLanguage'),
      oscpu: text('oscpu'),
      cpuClass: text('cpuClass'),
      cookieEnabled: flag('cookieEnabled'),
      pdfViewerEnabled: flag('pdfViewerEnabled'),
      doNotTrack: text('doNotTrack'),
      globalPrivacyControl: flag('globalPrivacyControl'),
      webdriver: flag('webdriver'),
      plugins: plugins(nav),
      mimeTypes: listOf(readProp(nav, 'mimeTypes'), 'type'),
      onLine: flag('onLine'),
    };
  },
};
