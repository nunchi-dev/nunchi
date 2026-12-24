import { expect, test } from '../harness.js';
import { micTrack } from './mic-track.js';

// audio.mic-track (A8) with Chromium's fake microphone. The launch flags force a worker of their
// own, so this file holds only this test.
test.skip(
  ({ browserName }) => browserName !== 'chromium',
  'fake media devices are a Chromium flag',
);
test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  },
});

test('reads the track, leaves out its ids and stops it', async ({ harness, page }) => {
  // Keep each stream the page gets, to check afterwards that the collector stopped its tracks.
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
  const mic = await micTrack(harness, page);
  expect(mic?.ok).toBe(true);
  expect(typeof mic?.raw?.label).toBe('string');
  expect(mic?.raw?.settings).not.toHaveProperty('deviceId');
  expect(mic?.raw?.settings).not.toHaveProperty('groupId');
  expect(typeof mic?.raw?.settings.sampleRate).toBe('number');
  const states = await page.evaluate(() =>
    (window as unknown as { __streams: MediaStream[] }).__streams.flatMap((stream) =>
      stream.getTracks().map((track) => track.readyState),
    ),
  );
  expect(states).toEqual(['ended']);
});
