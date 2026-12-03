import { expect, test } from '../harness.js';

/**
 * Chromium can stall an offline render with an HRTF panner for good when the render starts
 * before the HRTF database has begun loading, which a busy CPU makes likely (5 of 12 cold
 * Chromium runs under load here). The stalled context then keeps the page from unloading:
 * `page.goto` after a full collection never returned on W1's Linux CI runner. No collector may
 * ask for HRTF, and leaving the page after a full collection must be quick.
 */
test('no collector asks for an HRTF panner, and the page can be left after a full run', async ({
  harness,
  page,
}) => {
  await page.addInitScript(() => {
    const scope = window as unknown as {
      PannerNode?: { prototype: object };
      __pannerModels?: string[];
    };
    const proto = scope.PannerNode?.prototype;
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'panningModel') : undefined;
    const set = descriptor?.set;
    if (!proto || !descriptor || !set) return;
    const models: string[] = [];
    scope.__pannerModels = models;
    Object.defineProperty(proto, 'panningModel', {
      ...descriptor,
      set(this: unknown, value: unknown) {
        models.push(String(value));
        set.call(this, value);
      },
    });
  });
  await harness.open();
  const report = await harness.run({ consentTier: 'T1' });
  for (const result of report.results) {
    expect(result.ok, `${result.id}: ${JSON.stringify(result.err)}`).toBe(true);
  }
  const models = await page.evaluate(
    () => (window as unknown as { __pannerModels?: string[] }).__pannerModels ?? null,
  );
  if (models !== null) {
    expect(models).not.toContain('HRTF');
    // A2's panner variant ran, so the instrumentation saw it.
    if (report.results.some((r) => r.id === 'audio.offline.variants')) {
      expect(models).toContain('equalpower');
    }
  }
  const started = Date.now();
  const left = await Promise.race([
    page.goto('about:blank').then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 10_000)),
  ]);
  expect(left, `left after ${Date.now() - started} ms`).toBe(true);
});
