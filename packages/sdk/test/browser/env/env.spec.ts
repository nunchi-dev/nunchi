import type { RunReport, SignalId } from '../../../src/index.js';
import { expect, test } from '../harness.js';

const raw = <T>(report: RunReport, id: SignalId) =>
  report.results.find((r) => r.id === id && r.ctx === 'window')?.raw as T;

test.describe('env collectors (B1–B12)', () => {
  test('read the values the page itself sees, without side effects', async ({ harness, page }) => {
    await harness.open();
    const report = await harness.run({
      ids: [
        'env.navigator',
        'env.hardware',
        'env.screen',
        'env.intl',
        'env.permissions',
        'env.storage',
        'env.api-surface',
        'env.privacy-traces',
        'env.device-apis',
        'env.auth-payment',
      ],
    });
    for (const result of report.results) {
      expect(result.ok, `${result.id}: ${JSON.stringify(result.err)}`).toBe(true);
    }
    const expected = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      cores: navigator.hardwareConcurrency,
      width: screen.width,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }));
    expect(raw<{ userAgent: string }>(report, 'env.navigator').userAgent).toBe(expected.userAgent);
    expect(raw<{ hardwareConcurrency: number }>(report, 'env.hardware').hardwareConcurrency).toBe(
      expected.cores,
    );
    expect(raw<{ width: number }>(report, 'env.screen').width).toBe(expected.width);
    expect(raw<{ timeZone: string }>(report, 'env.intl').timeZone).toBe(expected.timeZone);
    const surface = raw<{ globalInterfaces: string[]; cssProperties: string[] }>(
      report,
      'env.api-surface',
    );
    expect(surface.globalInterfaces).toContain('HTMLCanvasElement');
    expect(surface.globalInterfaces).not.toContain('__nunchiSdk');
    expect(surface.cssProperties.length).toBeGreaterThan(200);
    const permissions = raw<{
      entries: Array<{ name: string; state: string | null; error: unknown }>;
    }>(report, 'env.permissions');
    // WebKit answers NotSupportedError for most names; every entry has a state or an error.
    for (const entry of permissions.entries) {
      expect(entry.state !== null || entry.error !== null).toBe(true);
    }
    await harness.expectClean();
  });

  test('also run in a dedicated worker, where window-only values are absent', async ({
    harness,
  }) => {
    await harness.openCollect();
    const outcome = await harness.outcome();
    const navigatorResults = outcome.report?.results.filter((r) => r.id === 'env.navigator') ?? [];
    expect(navigatorResults.map((r) => r.ctx)).toEqual(['window', 'worker']);
    const [window, worker] = navigatorResults.map(
      (r) => r.raw as { userAgent: string; plugins: string[] | null },
    );
    expect(worker?.userAgent).toBe(window?.userAgent);
    expect(worker?.plugins).toBeNull();
    expect(outcome.report?.results.some((r) => r.id === 'env.screen' && r.ctx === 'worker')).toBe(
      false,
    );
    await harness.expectClean();
  });
});
