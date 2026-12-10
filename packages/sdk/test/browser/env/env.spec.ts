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
    const screenRaw = raw<{ width: number; refreshRateHz: number | null }>(report, 'env.screen');
    expect(screenRaw.width).toBe(expected.width);
    // Frame timing is statistical and belongs to engine.timers, not to an emulator-class record.
    expect(screenRaw.refreshRateHz).toBeNull();
    expect(raw<{ timeZone: string }>(report, 'env.intl').timeZone).toBe(expected.timeZone);
    const surface = raw<{ globalInterfaces: string[]; cssProperties: string[] }>(
      report,
      'env.api-surface',
    );
    expect(surface.globalInterfaces).toContain('HTMLCanvasElement');
    expect(surface.globalInterfaces).not.toContain('__nunchiSdk');
    expect(surface.cssProperties.length).toBeGreaterThan(200);
    // The page's custom properties are not the engine's (review finding sdk-env-css-r2-1).
    await page.addStyleTag({
      content: ':root { --page: #fff } @property --registered { syntax: "*"; inherits: true }',
    });
    const again = await harness.run({ ids: ['env.api-surface'] });
    expect(raw<{ cssProperties: string[] }>(again, 'env.api-surface').cssProperties).toEqual(
      surface.cssProperties,
    );
    const permissions = raw<{
      entries: Array<{ name: string; state: string | null; error: unknown }>;
    }>(report, 'env.permissions');
    // WebKit answers NotSupportedError for most names; every entry has a state or an error.
    for (const entry of permissions.entries) {
      expect(entry.state !== null || entry.error !== null).toBe(true);
    }
    await harness.expectClean();
  });

  test('env.screen regenerates the same record run after run', async ({ harness }) => {
    await harness.open();
    const records: unknown[] = [];
    for (let run = 0; run < 3; run++) {
      records.push(raw(await harness.run({ ids: ['env.screen'] }), 'env.screen'));
    }
    // An emulator-class signal must regenerate bit for bit (ADR 0002).
    expect(records[1]).toEqual(records[0]);
    expect(records[2]).toEqual(records[0]);
    await harness.expectClean();
  });

  test('env.intl records a removed Intl as data', async ({ harness, page }) => {
    await harness.open();
    // Page scripts and extensions can remove Intl; FingerprintJS records that case.
    const expected = await page.evaluate(() => {
      Reflect.deleteProperty(window, 'Intl');
      const year = new Date().getFullYear();
      return {
        intl: false,
        dateTimeFormat: false,
        timeZone: null,
        locale: null,
        year,
        timezoneOffsetJanuary: new Date(year, 0, 1).getTimezoneOffset(),
        timezoneOffsetJuly: new Date(year, 6, 1).getTimezoneOffset(),
      };
    });
    const report = await harness.run({ ids: ['env.intl'] });
    const result = report.results.find((r) => r.id === 'env.intl');
    expect(result?.ok, JSON.stringify(result?.err)).toBe(true);
    const intl = result?.raw as { samples: Record<string, string | null> };
    expect(intl).toMatchObject(expected);
    expect(intl.samples.number).toBeNull();
    expect(intl.samples.dateString).toEqual(expect.any(String));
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
