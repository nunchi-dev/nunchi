import { expect, test } from '@playwright/test';
import {
  availableApis,
  captureConsole,
  FIXTURE,
  instrumentSideEffects,
  runInPage,
  sideEffectState,
  w2CollectorIds,
} from '../../fixtures/w2/harness.js';

/**
 * Console output that browsers emit for APIs a collector must call, documented in
 * docs/proposals/W2-contract.md. Anything else fails the test.
 */
const KNOWN_WARNINGS = [
  // Chromium: ScriptProcessorNode deprecation, research tier (audio.live.fft) only.
  /ScriptProcessorNode is deprecated/i,
  // WebGPU unavailable (headless or blocklisted GPU): Chromium and Firefox say so when an adapter
  // is requested, and requesting one is the only way to find out.
  /No available adapters/i,
  /WebGPU is disabled by blocklist/i,
  // Firefox without a usable GL driver (headless Linux, blocklisted GPU) reports each failed WebGL
  // context creation; the collectors stop after the first failure.
  /Failed to create WebGL context/i,
  // Firefox reports every WEBGL_lose_context release, which plan §7.5 requires (accepted by the
  // main session; W1's KNOWN_ENGINE_WARNINGS lists it too).
  /WebGL context was lost/i,
];

test('Bluetooth multipoint regression and side-effect checklist (plan §2.5, §7.5, §10.4)', async ({
  page,
}, testInfo) => {
  const logs = captureConsole(page);
  await instrumentSideEffects(page);
  await page.goto(FIXTURE);
  const apis = await availableApis(page);
  // A trusted click gives the page user activation, which audio.live.fft (T4) requires.
  await page.mouse.click(5, 5);

  // Every W2 collector in the build, research tier included.
  const ids = await w2CollectorIds(page);
  const report = await runInPage(page, ids, 'T4', true);
  testInfo.annotations.push({
    type: 'results',
    description: JSON.stringify(report.results.map((r) => [r.id, r.ok, Math.round(r.ms), r.err])),
  });
  const fft = report.results.find((r) => r.id === 'audio.live.fft');
  if (apis.AudioContext) {
    // Under a full concurrent run a slow engine may hit the per-run timeout; the regression is
    // about what happens next: the aborted run must still tear its context down.
    if (fft?.ok) {
      expect(fft.runs).toBe(3);
      expect((fft.raw as { stateAfterClose: string }).stateAfterClose).toBe('closed');
    } else {
      expect(fft?.err?.name).toBe('TimeoutError');
    }
  } else {
    expect(report.skipped).toContainEqual({ id: 'audio.live.fft', reason: 'unsupported' });
  }

  // "N seconds after the SDK ran, every AudioContext is closed."
  await page.waitForTimeout(1500);
  const state = await sideEffectState(page);
  testInfo.annotations.push({
    type: 'side-effects',
    description: JSON.stringify({ ...state, skipped: report.skipped }),
  });
  // audio.live.props opens one live context and audio.live.fft one per run (up to three).
  if (apis.AudioContext) expect(state.audioStates.length).toBeGreaterThanOrEqual(2);
  else expect(state.audioStates).toEqual([]);
  expect(
    state.audioStates.every((s) => s === 'closed'),
    state.audioStates.join(),
  ).toBe(true);
  const webgl = report.results.find((r) => r.id === 'render.webgl-params')?.raw as
    | { contextType: string | null }
    | undefined;
  if (webgl?.contextType) {
    expect(state.glReleased.length, 'WebGL contexts were created').toBeGreaterThan(0);
  }
  expect(state.glReleased.every(Boolean), 'every WebGL context released').toBe(true);
  expect(
    state.peerStates.every((s) => s === 'closed'),
    state.peerStates.join(),
  ).toBe(true);
  expect(state.iframes, 'no iframe left behind').toBe(0);
  expect(state.bodyChildren, 'no measuring host left behind').toBe(1);

  const unexpected = logs.filter(
    (entry) =>
      !KNOWN_WARNINGS.some((pattern) => entry.type === 'warning' && pattern.test(entry.text)),
  );
  testInfo.annotations.push({ type: 'console', description: JSON.stringify(logs) });
  expect(unexpected).toEqual([]);
});

test('audio.live.fft (AliExpress replica): three runs, each read once and closed', async ({
  page,
}) => {
  await instrumentSideEffects(page);
  await page.goto(FIXTURE);
  const apis = await availableApis(page);
  test.skip(!apis.AudioContext, 'this engine build has no Web Audio');
  await page.mouse.click(5, 5);
  const report = await runInPage(page, ['audio.live.fft'], 'T4', true);
  const [fft] = report.results;
  expect(fft?.err ?? null).toBeNull();
  expect(fft?.runs).toBe(3);
  const raw = fft?.raw as { stateAfterClose: string; timedOut: boolean; binCount: number | null };
  expect(raw.stateAfterClose).toBe('closed');
  if (!raw.timedOut) expect(raw.binCount).toBe(1024);
  const state = await sideEffectState(page);
  expect(state.audioStates).toEqual(['closed', 'closed', 'closed']);
});

test('below research consent no live FFT graph is ever built', async ({ page }) => {
  await instrumentSideEffects(page);
  await page.goto(FIXTURE);
  const apis = await availableApis(page);
  await page.mouse.click(5, 5);
  const report = await runInPage(page, ['audio.live.fft', 'audio.live.props'], 'T1', true);
  expect(report.skipped).toContainEqual({ id: 'audio.live.fft', reason: 'consent' });
  const state = await sideEffectState(page);
  expect(state.audioStates).toEqual(apis.AudioContext ? ['closed'] : []);
});
