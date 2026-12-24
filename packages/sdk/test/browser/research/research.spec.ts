import { expect, test } from '../harness.js';
import { blobFor, collectDirect, FIXTURE, runInPage, verifyBlob } from '../w2.js';

// The four research signals (T4, registry status research): GPU timing (R9), decoder output (A3),
// acoustic response (A9) and extension traces (E2). They are off by default and never run below
// research mode; A9 also needs the microphone grant, its own grant and a gesture.
const RESEARCH = [
  'render.gpu-timing',
  'audio.decode',
  'audio.acoustic-response',
  'ext.dom-traces',
] as const;

interface GpuTimingRaw {
  readonly traces: ReadonlyArray<{
    readonly method: string;
    readonly error: { readonly name: string } | null;
    readonly iterations: number;
    readonly samplesSha256: string | null;
  }>;
  readonly durationMs: number;
}

test.describe('research signals (T4 only)', () => {
  test('skip below research mode and touch no prompt API', async ({ harness }) => {
    await harness.open();
    // Both grants are given: below T4 they must still not start A9. (T3 would run audio.mic-track.)
    for (const consentTier of ['T1', 'T2'] as const) {
      const report = await harness.run({
        consentTier,
        grantedPermissions: ['microphone', 'acoustic-response'],
      });
      const skipped = new Map(report.skipped.map((s) => [s.id, s.reason]));
      for (const id of RESEARCH) {
        expect(
          report.results.some((r) => r.id === id),
          `${id} at ${consentTier}`,
        ).toBe(false);
        expect(['consent', 'unsupported'], `${id} at ${consentTier}`).toContain(skipped.get(id));
      }
    }
    await harness.expectClean();
  });

  test('time the GPU with both methods and release it', async ({ page }) => {
    await page.goto(FIXTURE);
    const [result] = await collectDirect<GpuTimingRaw>(page, ['render.gpu-timing'], {
      consentTier: 'T4',
    });
    expect(result?.error).toBeNull();
    const raw = result?.raw as GpuTimingRaw;
    expect(raw.traces.map((t) => t.method)).toEqual([
      'drawnapart-webgl2',
      'atomic-increment-webgpu',
    ]);
    expect(raw.durationMs).toBeLessThan(10_000);
    for (const trace of raw.traces) {
      if (trace.error) {
        expect(typeof trace.error.name, trace.method).toBe('string');
        continue;
      }
      expect(trace.iterations, trace.method).toBeGreaterThan(0);
      const bytes = await verifyBlob(blobFor(result as never, trace.samplesSha256));
      expect(bytes.byteLength, trace.method).toBe(trace.iterations * 4);
    }
  });

  test('keep the acoustic response off without its own grant and a gesture', async ({
    harness,
    page,
  }) => {
    await page.goto(FIXTURE);
    const both = ['microphone', 'acoustic-response'];
    // Outside the consent click (collect() and its interaction phase) it is not in the plan.
    const notConsentCall = await runInPage(page, ['audio.acoustic-response'], 'T4', true, both);
    expect(notConsentCall.results).toEqual([]);
    expect(['user-activation', 'unsupported']).toContain(notConsentCall.skipped[0]?.reason);
    const noGrant = await runInPage(
      page,
      ['audio.acoustic-response'],
      'T4',
      true,
      ['microphone'],
      true,
    );
    expect(noGrant.results).toEqual([]);
    expect(['permission', 'unsupported']).toContain(noGrant.skipped[0]?.reason);
    const noGesture = await runInPage(page, ['audio.acoustic-response'], 'T4', false, both, true);
    expect(noGesture.results).toEqual([]);
    expect(['user-activation', 'unsupported']).toContain(noGesture.skipped[0]?.reason);
    expect(await harness.promptCalls()).toEqual([]);
  });

  test('decode the reference clip in research mode', async ({ page }) => {
    await page.goto(FIXTURE);
    const report = await runInPage(page, ['audio.decode'], 'T4');
    const decode = report.results.find((r) => r.id === 'audio.decode');
    if (decode) expect(decode.ok, JSON.stringify(decode.err)).toBe(true);
    else expect(report.skipped).toContainEqual({ id: 'audio.decode', reason: 'unsupported' });
  });
});
