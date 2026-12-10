import { expect, test } from '../harness.js';

test.describe('consent collectors (T3: H4–H6)', () => {
  test('never run, and never touch a prompt API, without per-feature consent', async ({
    harness,
  }) => {
    await harness.open();
    const report = await harness.run({ consentTier: 'T3', grantedPermissions: [] });
    const skipped = new Map(report.skipped.map((s) => [s.id, s.reason]));
    for (const id of ['hw.screen-details', 'hw.device-list', 'hw.geolocation'] as const) {
      expect(
        report.results.some((r) => r.id === id),
        id,
      ).toBe(false);
    }
    expect(skipped.get('hw.geolocation')).toBe('permission');
    expect(['permission', 'unsupported']).toContain(skipped.get('hw.screen-details'));
    await harness.expectClean();
  });

  test('read the position after consent, through collectAfterConsent', async ({
    harness,
    page,
    context,
  }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: 37.5665, longitude: 126.978, accuracy: 25 });
    await harness.openCollect({ autorun: '0' });
    const outcome = await page.evaluate(async () => {
      const sdk = window.__nunchiSdk;
      if (!sdk) throw new Error('SDK missing');
      const options = (window as unknown as { __nunchiOptions: Parameters<typeof sdk.collect>[0] })
        .__nunchiOptions;
      return sdk.collectAfterConsent({
        ...options,
        consentTier: 'T3',
        grantedPermissions: ['geolocation'],
        ids: ['hw.geolocation'],
      });
    });
    expect(outcome.status).toBe('sent');
    const { collects } = await harness.captured();
    const payload = collects[0]?.payload as {
      mode: string;
      grantedPermissions: string[];
      signals: Array<{ id: string; ok: boolean; raw: { latitude: number; longitude: number } }>;
    };
    expect(payload.mode).toBe('delta');
    expect(payload.grantedPermissions).toEqual(['geolocation']);
    const geolocation = payload.signals.find((s) => s.id === 'hw.geolocation');
    expect(geolocation?.ok).toBe(true);
    expect(geolocation?.raw.latitude).toBeCloseTo(37.5665, 4);
    expect(geolocation?.raw.longitude).toBeCloseTo(126.978, 3);
    // The one prompt-capable call is the consented one.
    expect((await harness.promptCalls()).map((c) => c.api)).toEqual([
      'Geolocation.prototype.getCurrentPosition',
    ]);
  });
});
