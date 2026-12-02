import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { adblockCollector } from '../../../src/collectors/ext/adblock.js';
import { automationCollector } from '../../../src/collectors/ext/automation.js';
import { domTracesCollector } from '../../../src/collectors/ext/dom-traces.js';
import {
  addStyleString,
  FPJS_PROBE_SET,
  fpjsSelectors,
  parseSimpleCssSelector,
} from '../../../src/collectors/ext/fpjs-blockers.js';
import { FPJS_FILTERS } from '../../../src/collectors/ext/fpjs-filters.js';
import { skipReason } from '../../../src/core/runner.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

describe('ext.automation', () => {
  it('finds driver markers, an own webdriver property and the notification mismatch', async () => {
    const navigatorProto = {};
    const navigator = Object.create(navigatorProto, {
      webdriver: { value: false, enumerable: true },
      userAgent: { value: 'Mozilla/5.0 HeadlessChrome/143.0.0.0' },
      plugins: { value: { length: 0 } },
      permissions: { value: { query: async () => ({ state: 'prompt' }) } },
    });
    const scope = {
      navigator,
      document: { $cdc_asdjflasutopfhvcZLmcfl_: {} },
      __playwright__binding__: () => undefined,
      Notification: { permission: 'denied' },
      chrome: { runtime: {}, app: {} },
    };
    const raw = await automationCollector.collect(fakeContext(scope));
    expect(raw).toMatchObject({
      webdriver: false,
      webdriverDefinition: 'own',
      notificationPermission: 'denied',
      notificationQueryState: 'prompt',
      chromeKeys: ['app', 'runtime'],
      pluginsLength: 0,
      headlessToken: true,
    });
    expect(raw.globalMarkers).toContain('__playwright__binding__');
    expect(raw.documentMarkers).toEqual(['$cdc_asdjflasutopfhvcZLmcfl_']);
  });
});

describe('ext collectors needing a document', () => {
  it('are unsupported without one', () => {
    const env = fakeEnvironment({});
    expect(adblockCollector.supports?.(env)).toBe(false);
    expect(domTracesCollector.supports?.(env)).toBe(false);
  });

  it('run extension probing only in research mode (T4)', () => {
    const options = { env: fakeEnvironment({ document: {} }), context: 'window' as const };
    expect(skipReason(domTracesCollector, { ...options, consentTier: 'T3' })).toBe('consent');
    expect(skipReason(domTracesCollector, { ...options, consentTier: 'T4' })).toBeNull();
  });
});

describe('ext.adblock FingerprintJS selectors', () => {
  const W9_FILTERS = new URL(
    '../../../../../analysis/src/nunchi_analysis/adapters/data/fingerprintjs_5_3_0_filters.json',
    import.meta.url,
  );

  it('decodes the 205 selectors of the 5.3.0 list, all parseable and none a dialog', () => {
    const selectors = fpjsSelectors(atob);
    expect(FPJS_PROBE_SET).toBe('fpjs-5.3.0-filters');
    expect(adblockCollector.params?.probeSet).toBe(FPJS_PROBE_SET);
    expect(selectors).toHaveLength(205);
    expect(new Set(selectors).size).toBe(205);
    expect(selectors.slice(0, 5)).toEqual([
      '#Iklan-Melayang',
      '#Kolom-Iklan-728',
      '#SidebarIklan-wrapper',
      '[title="ALIENBOLA" i]',
      '#Box-Banner-ads',
    ]);
    for (const selector of selectors) {
      const [tag] = parseSimpleCssSelector(selector);
      expect(tag?.toLowerCase(), selector).not.toBe('dialog');
    }
  });

  it('parses simple selectors as FingerprintJS does', () => {
    expect(parseSimpleCssSelector('a[href*="/clickthrgh.asp?"]')).toEqual([
      'a',
      { href: ['/clickthrgh.asp?'] },
    ]);
    expect(parseSimpleCssSelector('[title="ALIENBOLA" i]')).toEqual([
      undefined,
      { title: ['ALIENBOLA'] },
    ]);
    expect(parseSimpleCssSelector('div.holidAds#x.y')).toEqual([
      'div',
      { class: ['holidAds', 'y'], id: ['x'] },
    ]);
    expect(parseSimpleCssSelector('a[href*=macau-uta-popup]')).toEqual([
      'a',
      { href: ['macau-uta-popup'] },
    ]);
    expect(() => parseSimpleCssSelector('a:hover')).toThrow("Unexpected syntax 'a:hover'");
  });

  it('applies style declarations with their priority', () => {
    const calls: unknown[][] = [];
    const style = { setProperty: (...args: unknown[]) => calls.push(args) };
    addStyleString(
      style as unknown as CSSStyleDeclaration,
      'display: block; width: 88px !important;',
    );
    expect(calls).toEqual([
      ['display', 'block', ''],
      ['width', '88px', 'important'],
    ]);
  });

  it.skipIf(!existsSync(W9_FILTERS))('carries the list of the W9 adapters', () => {
    const data = JSON.parse(readFileSync(W9_FILTERS, 'utf8')) as { filters: unknown };
    expect(FPJS_FILTERS).toEqual(data.filters);
  });
});
