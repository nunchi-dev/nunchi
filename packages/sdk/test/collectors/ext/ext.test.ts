import { describe, expect, it } from 'vitest';
import { adblockCollector } from '../../../src/collectors/ext/adblock.js';
import { automationCollector } from '../../../src/collectors/ext/automation.js';
import { domTracesCollector } from '../../../src/collectors/ext/dom-traces.js';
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
