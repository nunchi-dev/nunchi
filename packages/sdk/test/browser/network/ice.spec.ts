import { expect, test } from '@playwright/test';
import {
  availableApis,
  FIXTURE,
  instrumentSideEffects,
  runInPage,
  sideEffectState,
} from '../../fixtures/w2/harness.js';

test('media.ice gathers host candidates without a server and closes the connection', async ({
  page,
}, testInfo) => {
  await instrumentSideEffects(page);
  await page.goto(FIXTURE);
  const apis = await availableApis(page);
  const report = await runInPage(page, ['media.ice']);
  if (!apis.RTCPeerConnection) {
    expect(report.skipped).toEqual([{ id: 'media.ice', reason: 'unsupported' }]);
    test.skip(true, 'this engine build has no WebRTC');
  }
  const [result] = report.results;
  expect(result?.err).toBeNull();
  const raw = result?.raw as {
    iceServers: string[];
    candidates: Array<{ type: string | null; address: string | null; candidate: string }>;
    candidateErrors: unknown[];
    gatheringComplete: boolean;
  };
  testInfo.annotations.push({
    type: 'candidates',
    description: raw.candidates.map((c) => c.candidate).join(' | '),
  });
  expect(raw.iceServers).toEqual([]);
  // Without servers nothing can fail; with Nunchi's TURN probe a 486 lands here.
  expect(raw.candidateErrors).toEqual([]);
  expect(raw.gatheringComplete).toBe(true);
  for (const candidate of raw.candidates) {
    expect(candidate.type).toBe('host');
    expect(candidate.candidate).toContain(' typ host');
  }
  const state = await sideEffectState(page);
  expect(state.peerStates).toEqual(['closed']);
});
