import { expect, test } from '../harness.js';
import { FIXTURE, runInPage } from '../w2.js';

// audio.acoustic-response (A9) with Chromium's fake microphone. The launch flags force a worker of
// their own, so this file holds only this test.
test.skip(
  ({ browserName }) => browserName !== 'chromium',
  'fake media devices are a Chromium flag',
);
test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  },
});

interface AcousticRaw {
  readonly sampleRate: number;
  readonly noiseDb: ReadonlyArray<number | null>;
  readonly responseDb: ReadonlyArray<number | null>;
  readonly sweepFrames: number;
  readonly stateAfterClose: string;
}

test('measures band levels after both grants, then stops the track and closes', async ({
  harness,
  page,
}) => {
  await page.addInitScript(() => {
    const streams: MediaStream[] = [];
    (window as unknown as { __streams: MediaStream[] }).__streams = streams;
    const original = MediaDevices.prototype.getUserMedia;
    MediaDevices.prototype.getUserMedia = async function (constraints) {
      const stream = await original.call(this, constraints);
      streams.push(stream);
      return stream;
    };
  });
  await page.goto(FIXTURE);
  await page.mouse.click(5, 5);
  const report = await runInPage(
    page,
    ['audio.acoustic-response'],
    'T4',
    true,
    ['microphone', 'acoustic-response'],
    true,
  );
  const result = report.results.find((r) => r.id === 'audio.acoustic-response');
  expect(result?.ok, JSON.stringify(result?.err)).toBe(true);
  const raw = result?.raw as AcousticRaw;
  expect(raw.sampleRate).toBeGreaterThan(0);
  expect(raw.noiseDb).toHaveLength(17);
  expect(raw.responseDb).toHaveLength(17);
  expect(raw.sweepFrames).toBeGreaterThan(0);
  expect(raw.stateAfterClose).toBe('closed');
  const states = await page.evaluate(() =>
    (window as unknown as { __streams: MediaStream[] }).__streams.flatMap((stream) =>
      stream.getTracks().map((track) => track.readyState),
    ),
  );
  expect(states.length).toBeGreaterThan(0);
  expect(states.every((s) => s === 'ended')).toBe(true);
  expect((await harness.promptCalls()).map((c) => c.api)).toEqual(
    states.map(() => 'MediaDevices.prototype.getUserMedia'),
  );
});

test('runs from collectAfterConsent at T4 without ids, and not from the same call at T3', async ({
  harness,
  page,
}) => {
  await harness.openCollect({ autorun: '0' });
  // A click right before each call: collectAfterConsent checks that the click still counts.
  const consent = async (consentTier: 'T3' | 'T4') => {
    await page.mouse.click(5, 5);
    return page.evaluate(async (consentTier) => {
      const sdk = window.__nunchiSdk;
      if (!sdk) throw new Error('SDK missing');
      const options = (window as unknown as { __nunchiOptions: Parameters<typeof sdk.collect>[0] })
        .__nunchiOptions;
      const outcome = await sdk.collectAfterConsent({
        ...options,
        consentTier,
        grantedPermissions: ['microphone', 'acoustic-response'],
      });
      return {
        status: outcome.status,
        results: (outcome.report?.results ?? []).map((r: { id: string; ok: boolean }) => [
          r.id,
          r.ok,
        ]),
        skipped: outcome.report?.skipped ?? [],
      };
    }, consentTier);
  };
  const t3 = await consent('T3');
  expect(t3.results.map((entry) => entry[0])).not.toContain('audio.acoustic-response');
  expect(t3.skipped).toContainEqual({ id: 'audio.acoustic-response', reason: 'consent' });
  const t4 = await consent('T4');
  expect(t4.status).toBe('sent');
  expect(t4.results).toContainEqual(['audio.acoustic-response', true]);
});
