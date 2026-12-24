import { expect, test } from '../harness.js';
import {
  AUTORUN,
  autorunResult,
  captureConsole,
  instrumentSideEffects,
  sideEffectState,
  unexpectedConsole,
} from '../w2.js';

/**
 * Pages the visitor has not interacted with (plan §1.3, §7.5; review sdk-audio-2). The other
 * side-effect tests click first, so they cannot see what a collector does before a gesture. Here
 * the page itself starts the run on load (autorun.js) and the browsers block autoplay the way
 * their stable builds do by default, whatever the test runner's defaults are.
 */
test.use({
  launchOptions: async ({ browserName }, use) => {
    if (browserName === 'chromium') {
      await use({ args: ['--autoplay-policy=document-user-activation-required'] });
    } else if (browserName === 'firefox') {
      await use({
        firefoxUserPrefs: {
          'media.autoplay.default': 1,
          'media.autoplay.blocking_policy': 0,
          'media.autoplay.block-webaudio': true,
        },
      });
    } else {
      await use({});
    }
  },
});

/** Firefox's console warning for a live AudioContext built before any user gesture. */
const AUTOPLAY_WARNING = /AudioContext was prevented from starting automatically/i;

test('control: a live AudioContext built before a gesture is blocked, and Firefox says so', async ({
  page,
  browserName,
}) => {
  const logs = captureConsole(page);
  await page.goto(`${AUTORUN}?mode=construct`);
  const result = await autorunResult(page);
  test.skip(result.state === null, 'this engine build has no Web Audio');
  // The page really had no gesture, and autoplay really is blocked in this browser.
  expect(result.activeBefore).not.toBe(true);
  if (browserName !== 'webkit') expect(result.state).toBe('suspended');
  // This is what an ungated collector would cause, and it shows that the console capture of the
  // tests below sees it: Firefox warns on construction alone, Chromium only on resume() or start().
  const warned = logs.some(
    (entry) => entry.type === 'warning' && AUTOPLAY_WARNING.test(entry.text),
  );
  expect(warned).toBe(browserName === 'firefox');
});

for (const tier of ['T1', 'T2', 'T4'] as const) {
  test(`no live AudioContext and a clean console before any gesture (consent ${tier})`, async ({
    page,
  }, testInfo) => {
    const logs = captureConsole(page);
    await instrumentSideEffects(page);
    await page.goto(`${AUTORUN}?tier=${tier}`);
    const result = await autorunResult(page);
    expect(result.activeBefore).not.toBe(true);
    const report = result.report;
    testInfo.annotations.push({
      type: 'skipped',
      description: JSON.stringify(report?.skipped ?? []),
    });
    // Neither live-context collector ran: consent keeps them out below their tier, and the
    // missing gesture at or above it.
    const ran = report?.results.map((r) => r.id) ?? [];
    expect(ran).not.toContain('audio.live.props');
    expect(ran).not.toContain('audio.live.fft');
    const reasons = new Map(report?.skipped.map((s) => [s.id, s.reason]));
    if (reasons.get('audio.live.props') !== 'unsupported') {
      expect(reasons.get('audio.live.props')).toBe(tier === 'T1' ? 'consent' : 'user-activation');
      expect(reasons.get('audio.live.fft')).toBe(tier === 'T4' ? 'user-activation' : 'consent');
    }
    const state = await sideEffectState(page);
    expect(state.audioStates, 'no live AudioContext was constructed').toEqual([]);
    testInfo.annotations.push({ type: 'console', description: JSON.stringify(logs) });
    expect(unexpectedConsole(logs, { research: tier === 'T4' })).toEqual([]);
    expect(logs.filter((entry) => AUTOPLAY_WARNING.test(entry.text))).toEqual([]);
  });
}
