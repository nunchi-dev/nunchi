import type { Page } from '@playwright/test';
import { expect, type Harness } from '../harness.js';

/** Runs audio.mic-track through `collectAfterConsent` and returns its signal from the payload. */
export async function micTrack(harness: Harness, page: Page) {
  await harness.openCollect({ autorun: '0' });
  const outcome = await page.evaluate(async () => {
    const sdk = window.__nunchiSdk;
    if (!sdk) throw new Error('SDK missing');
    const options = (window as unknown as { __nunchiOptions: Parameters<typeof sdk.collect>[0] })
      .__nunchiOptions;
    return sdk.collectAfterConsent({
      ...options,
      consentTier: 'T3',
      grantedPermissions: ['microphone'],
      ids: ['audio.mic-track'],
    });
  });
  expect(outcome.status).toBe('sent');
  const { collects } = await harness.captured();
  const payload = collects[0]?.payload as {
    signals: Array<{
      id: string;
      ok: boolean;
      err?: { name: string };
      raw?: { label: string | null; settings: Record<string, unknown> };
    }>;
  };
  // The one prompt-capable call is the consented one.
  expect((await harness.promptCalls()).map((c) => c.api)).toEqual([
    'MediaDevices.prototype.getUserMedia',
  ]);
  return payload.signals.find((s) => s.id === 'audio.mic-track');
}
