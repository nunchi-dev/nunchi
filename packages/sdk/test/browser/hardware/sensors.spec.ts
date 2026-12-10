import { expect, test } from '../harness.js';

const STARTED = [
  'Accelerometer',
  'LinearAccelerationSensor',
  'GravitySensor',
  'Gyroscope',
  'AbsoluteOrientationSensor',
  'RelativeOrientationSensor',
];

interface SensorProbe {
  sensor: string;
  present: boolean;
  policyAllowed: boolean | null;
  error: { name: string } | null;
}

test.describe('generic sensors (H2)', () => {
  // Review finding sdk-engine-hw-storage-6: on a page whose Permissions Policy disallows the motion
  // sensors, every sensor the collector constructed logged a policy violation as a console error
  // and queued a permissions-policy-violation report.
  test('construct no sensor the page Permissions Policy disallows', async ({ harness, page }) => {
    await page.route('**/harness.html', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          'permissions-policy': 'accelerometer=(), gyroscope=(), magnetometer=()',
        },
      });
    });
    await harness.open();
    await page.evaluate(() => {
      const w = window as unknown as { __reports: string[]; __observer?: ReportingObserver };
      w.__reports = [];
      if (typeof ReportingObserver !== 'function') return;
      w.__observer = new ReportingObserver(
        (reports) => {
          for (const report of reports) w.__reports.push(`${report.type} ${report.url}`);
        },
        { buffered: true },
      );
      w.__observer.observe();
    });
    const report = await harness.run({ ids: ['hw.generic-sensors'] });
    const result = report.results.find((r) => r.id === 'hw.generic-sensors');
    expect(result?.ok).toBe(true);
    const sensors = (result?.raw as { sensors: SensorProbe[] } | undefined)?.sensors ?? [];
    for (const probe of sensors.filter((s) => s.present && STARTED.includes(s.sensor))) {
      expect(probe, probe.sensor).toMatchObject({ policyAllowed: false, error: null });
    }
    const reports = await page.evaluate(() => {
      const w = window as unknown as { __reports: string[]; __observer?: ReportingObserver };
      const queued = (w.__observer?.takeRecords() ?? []).map((r) => `${r.type} ${r.url}`);
      return [...w.__reports, ...queued];
    });
    expect(reports).toEqual([]);
    await harness.expectClean();
  });
});
