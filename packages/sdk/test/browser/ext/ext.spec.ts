import type { AdblockRaw } from '../../../src/collectors/ext/adblock.js';
import type { AutomationRaw } from '../../../src/collectors/ext/automation.js';
import type { DomTracesRaw } from '../../../src/collectors/ext/dom-traces.js';
import { expect, test } from '../harness.js';

test.describe('ext collectors (E1, E2, E5)', () => {
  test('see no blocker in a clean browser and a simulated cosmetic filter otherwise', async ({
    harness,
    page,
  }) => {
    await harness.open();
    const clean = (await harness.run({ ids: ['ext.adblock'] })).results[0]?.raw as AdblockRaw;
    expect(clean.hiddenCount).toBe(0);
    expect(clean.probeSet).toBe('fpjs-5.3.0-filters');
    expect(clean.blockedSelectors).toEqual([]);
    // Test-only stand-in for a blocker's injected cosmetic filter.
    await page.addStyleTag({
      content: '.adsbygoogle, #ad_banner, #Iklan-Melayang, .quangcao { display: none !important; }',
    });
    const blocked = (await harness.run({ ids: ['ext.adblock'] })).results[0]?.raw as AdblockRaw;
    expect(blocked.baits.filter((b) => b.hidden).map((b) => b.selector)).toEqual([
      '#ad_banner',
      '.adsbygoogle',
    ]);
    expect(blocked.blockedSelectors).toEqual(['#Iklan-Melayang', '.quangcao']);
    await harness.expectClean();
  });

  test('report automation traces', async ({ harness }) => {
    await harness.open();
    const report = await harness.run({ ids: ['ext.automation'] });
    const raw = report.results[0]?.raw as AutomationRaw;
    expect(raw.webdriver).toBe(true);
    expect(raw.webdriverDefinition).toBe('prototype');
    await harness.expectClean();
  });

  test('look for extension DOM traces only in research mode', async ({ harness, page }) => {
    await harness.open();
    const consented = await harness.run({ ids: ['ext.dom-traces'], consentTier: 'T1' });
    expect(consented.skipped).toEqual([{ id: 'ext.dom-traces', reason: 'consent' }]);
    await page.evaluate(() => {
      document.body.appendChild(document.createElement('grammarly-desktop-integration'));
    });
    const research = await harness.run({ ids: ['ext.dom-traces'], consentTier: 'T4' });
    const raw = research.results[0]?.raw as DomTracesRaw;
    expect(raw.matched).toEqual(['grammarly']);
    await harness.expectClean();
  });
});
