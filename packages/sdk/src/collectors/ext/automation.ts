import { attempt, ownNames, settle } from '../../core/probe.js';
import { asBoolean, asString, readProp } from '../../core/read.js';
import type { Collector } from '../../core/types.js';

/** Global and document property names left by automation drivers. */
const MARKERS =
  /^(\$?cdc_|\$wdc_|__webdriver|__driver_|__selenium|_selenium|__fxdriver|_Selenium_IDE_Recorder|__nightmare|_phantom|callPhantom|domAutomation|__playwright|__pw|__puppeteer|puppeteer|__lastWatirAlert|__webdriverFunc|awesomium|spawn$|emit$|Buffer$)/;

/** Raw automation and headless indicators (registry: ext.automation, catalog E5). */
export interface AutomationRaw {
  readonly webdriver: boolean | null;
  /** Where `webdriver` is defined: prototype accessor (native), own property, or absent. */
  readonly webdriverDefinition: 'prototype' | 'own' | 'absent';
  /** Global and document property names matching driver markers. */
  readonly globalMarkers: string[];
  readonly documentMarkers: string[];
  /** `Notification.permission` versus `permissions.query({name: 'notifications'})`. */
  readonly notificationPermission: string | null;
  readonly notificationQueryState: string | null;
  /** Keys of `window.chrome` (headless and automation builds differ). */
  readonly chromeKeys: string[] | null;
  readonly pluginsLength: number | null;
  readonly mimeTypesLength: number | null;
  /** HeadlessChrome brand or UA token. */
  readonly headlessToken: boolean;
}

export const automationCollector: Collector<AutomationRaw> = {
  id: 'ext.automation',
  version: 1,
  tier: 'T1',
  stability: 'M',
  cost: 'cheap',
  contexts: ['window', 'worker'],
  timeoutMs: 1000,
  params: { markers: MARKERS.source },
  async collect({ env }) {
    const scope = env.global;
    const navigator = readProp(scope, 'navigator');
    const document = readProp(scope, 'document');
    const own = attempt(() => (navigator ? Object.hasOwn(navigator, 'webdriver') : false));
    const proto = navigator ? Object.getPrototypeOf(navigator) : null;
    const onProto = attempt(() => (proto ? Object.hasOwn(proto, 'webdriver') : false));
    const permissions = readProp(navigator, 'permissions');
    const query = readProp(permissions, 'query');
    const notificationQuery =
      typeof query === 'function'
        ? await settle(
            Promise.resolve().then(() =>
              (query as (d: object) => Promise<PermissionStatus>).call(permissions, {
                name: 'notifications',
              }),
            ),
            500,
            'permissions.query',
          )
        : null;
    const chrome = readProp(scope, 'chrome');
    const brands = readProp(readProp(navigator, 'userAgentData'), 'brands');
    const userAgent = asString(readProp(navigator, 'userAgent')) ?? '';
    return {
      webdriver: asBoolean(readProp(navigator, 'webdriver')),
      webdriverDefinition:
        own.ok && own.value ? 'own' : onProto.ok && onProto.value ? 'prototype' : 'absent',
      globalMarkers: (ownNames(scope) ?? []).filter((name) => MARKERS.test(name)),
      documentMarkers: (ownNames(document) ?? []).filter((name) => MARKERS.test(name)),
      notificationPermission: asString(readProp(readProp(scope, 'Notification'), 'permission')),
      notificationQueryState: notificationQuery?.ok
        ? asString(readProp(notificationQuery.value, 'state'))
        : null,
      chromeKeys: chrome && typeof chrome === 'object' ? (ownNames(chrome) ?? []).sort() : null,
      pluginsLength:
        typeof readProp(readProp(navigator, 'plugins'), 'length') === 'number'
          ? (readProp(readProp(navigator, 'plugins'), 'length') as number)
          : null,
      mimeTypesLength:
        typeof readProp(readProp(navigator, 'mimeTypes'), 'length') === 'number'
          ? (readProp(readProp(navigator, 'mimeTypes'), 'length') as number)
          : null,
      headlessToken:
        /HeadlessChrome/.test(userAgent) ||
        (Array.isArray(brands) &&
          brands.some((b) => /Headless/i.test(String(readProp(b, 'brand'))))),
    };
  },
};
