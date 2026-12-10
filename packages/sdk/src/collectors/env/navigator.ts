import { attempt, encodeJs, type JsValue } from '../../core/probe.js';
import {
  asBoolean,
  asString,
  listLength,
  listOf,
  MAX_LIST_LENGTH,
  readProp,
  stringArray,
} from '../../core/read.js';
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
 * Raw `navigator` values (registry: env.navigator, catalog B1), exactly as exposed. Fields follow
 * W9 contract §2 (FingerprintJS, ThumbmarkJS and ClientJS read them). The string fields hold what
 * was read (W9's decision, ADR 0002): a string as is, `{"$js": "undefined"}` when the property is
 * absent or its getter throws, `null` when it is `null`, and any other value through `encodeJs`,
 * so a page that set `navigator.platform` to a number keeps the number. Absence is itself
 * informative (`oscpu` exists only in Firefox). The other fields are `null` when absent
 * (`plugins` is missing in workers) or when they cannot be read, such as a list a page put there
 * with a length no browser has.
 */
export interface NavigatorRaw {
  readonly userAgent: JsValue;
  readonly appVersion: JsValue;
  readonly platform: JsValue;
  readonly vendor: JsValue;
  readonly vendorSub: JsValue;
  readonly product: JsValue;
  readonly productSub: JsValue;
  /** `navigator.javaEnabled()`; `null` when the method is missing. */
  readonly javaEnabled: boolean | null;
  readonly language: JsValue;
  /** As returned: an array (copied), a string in legacy browsers, or `null`. */
  readonly languages: string[] | string | null;
  readonly userLanguage: JsValue;
  readonly browserLanguage: JsValue;
  readonly systemLanguage: JsValue;
  readonly oscpu: JsValue;
  readonly cpuClass: JsValue;
  readonly cookieEnabled: boolean | null;
  readonly pdfViewerEnabled: boolean | null;
  readonly doNotTrack: JsValue;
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
  // A value without a length is an empty list, as FingerprintJS reads it.
  const length = typeof readProp(list, 'length') === 'number' ? listLength(list) : 0;
  if (length === null) return null;
  // The plugins and their MIME types together are no more than any browser has.
  let room = MAX_LIST_LENGTH - length;
  return Array.from({ length }, (_, i): PluginRaw | null => {
    const plugin = readProp(list, String(i));
    if (!plugin) return null;
    const mimeCount = listLength(plugin) ?? 0;
    room -= mimeCount;
    if (room < 0) throw new RangeError('navigator.plugins has too many MIME types');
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
  return typeof value === 'string' ? value : stringArray(value);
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
    // `readProp` and `encodeJs` never throw; a list a page replaced can (a Proxy), and must not
    // take the other fields with it (review sdk-env-css-r5-4).
    const field = <T>(read: () => T): T | null => {
      const result = attempt(read);
      return result.ok ? result.value : null;
    };
    const text = (key: string): JsValue => encodeJs(readProp(nav, key));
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
      languages: field(() => languages(nav)),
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
      plugins: field(() => plugins(nav)),
      mimeTypes: field(() => listOf(readProp(nav, 'mimeTypes'), 'type')),
      onLine: flag('onLine'),
    };
  },
};
