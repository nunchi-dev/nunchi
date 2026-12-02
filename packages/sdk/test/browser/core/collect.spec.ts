import { createHash } from 'node:crypto';
import { stableStringify } from '../../../src/core/stable.js';
import { expect, test } from '../harness.js';

// End-to-end runs of collect() against the mock ingest server: plan, payload envelope, and the
// duplicate-collection layers the SDK owns (docs/specs/dedup.md, layers 1–3).

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test.describe('collect()', () => {
  test('follows the plan and posts one gzip payload with the dedup envelope', async ({
    harness,
  }) => {
    await harness.openCollect();
    const outcome = await harness.outcome();
    expect(outcome.status).toBe('sent');
    const { plans, collects } = await harness.captured();
    expect(plans).toHaveLength(1);
    expect(plans[0]?.body).toMatchObject({ planRequestVersion: 1, sid: harness.sid });
    expect(collects).toHaveLength(1);
    const [sent] = collects;
    expect(sent?.gzip).toBe(true);
    expect(sent?.contentEncoding).toBe('gzip');
    expect(sent?.payload).toMatchObject({
      payloadVersion: 1,
      sid: harness.sid,
      mode: 'full',
      attempt: 1,
      planId: outcome.planId,
      envDigest: outcome.envDigest,
      payloadId: outcome.payloadId,
    });
    expect(String(sent?.payload.payloadId)).toMatch(UUID_V7);
    expect(String(sent?.payload.envDigest)).toMatch(/^[0-9a-f]{64}$/);
    await harness.expectClean();
  });

  test('keeps unpaired surrogates losslessly and sends only I-JSON', async ({ harness, page }) => {
    // Test-only: a user agent holding an unpaired surrogate, as a page or an extension can set it.
    // The mock ingest answers 400 to a body that is not I-JSON, as the real one does.
    await page.addInitScript(() => {
      const userAgent = `Mozilla/5.0 (Test) ${String.fromCharCode(0xd800)} lone`;
      Object.defineProperty(Navigator.prototype, 'userAgent', {
        get: () => userAgent,
        configurable: true,
      });
    });
    await harness.openCollect({ contexts: 'off' });
    expect((await harness.outcome()).status).toBe('sent');
    const { plans, collects } = await harness.captured();
    // The plan request's summary is made well-formed, and envDigest covers exactly what was sent.
    const env = plans[0]?.body.env as Record<string, unknown>;
    expect(env.userAgent).toBe(`Mozilla/5.0 (Test) ${String.fromCharCode(0xfffd)} lone`);
    const payload = collects[0]?.payload as {
      envDigest: string;
      signals: Array<{ id: string; raw?: { userAgent?: unknown } }>;
    };
    expect(createHash('sha256').update(stableStringify(env)).digest('hex')).toBe(payload.envDigest);
    // The raw record keeps every UTF-16 code unit.
    const units = Array.from('Mozilla/5.0 (Test) _ lone', (c) => c.charCodeAt(0));
    units[19] = 0xd800;
    const navigator = payload.signals.find((signal) => signal.id === 'env.navigator');
    expect(navigator?.raw?.userAgent).toEqual({ $js: 'string', v: units });
    await harness.expectClean();
  });

  test('falls back to a full run without planId when the plan does not come', async ({
    harness,
  }) => {
    await harness.configure({ plan: 'timeout' });
    const started = Date.now();
    await harness.openCollect({ contexts: 'off', planTimeout: '1500' });
    const outcome = await harness.outcome();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
    expect(outcome).toMatchObject({ status: 'sent', mode: 'full', planId: null });
    const { collects } = await harness.captured();
    expect(collects[0]?.payload.planId).toBeUndefined();
  });

  test('sends a heartbeat without signals for a fresh browser', async ({ harness }) => {
    await harness.configure({ plan: { mode: 'heartbeat', reason: 'fresh', collect: [] } });
    await harness.openCollect({ contexts: 'off' });
    expect((await harness.outcome()).mode).toBe('heartbeat');
    const { collects } = await harness.captured();
    expect(collects[0]?.payload).toMatchObject({ mode: 'heartbeat', signals: [] });
  });

  test('sends nothing when the plan says none', async ({ harness }) => {
    await harness.configure({ plan: { mode: 'none', reason: 'rate-limited', collect: [] } });
    await harness.openCollect({ contexts: 'off' });
    expect(await harness.outcome()).toMatchObject({ status: 'skipped', mode: 'none' });
    expect((await harness.captured()).collects).toEqual([]);
  });

  test('two tabs opened together collect once', async ({ harness, page }) => {
    const second = await page.context().newPage();
    await Promise.all([harness.openCollect(), harness.openCollect({}, second)]);
    const [a, b] = await Promise.all([harness.outcome(), harness.outcome(second)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(['follower', 'sent']);
    expect(a.payloadId).toBe(b.payloadId);
    const { plans, collects } = await harness.captured();
    expect(plans).toHaveLength(1);
    expect(collects).toHaveLength(1);
    await second.close();
  });

  test('fetch and sendBeacon of one run share the payloadId', async ({ harness, page }) => {
    // Keep the fetch unanswered, then leave the page: pagehide sends the beacon.
    await harness.configure({ collectDelayMs: 5000 });
    await harness.openCollect({ contexts: 'off' });
    await expect.poll(async () => (await harness.captured()).collects.length).toBe(1);
    await page.goto('/harness.html');
    await expect
      .poll(async () => (await harness.captured()).collects.length, { timeout: 15_000 })
      .toBe(2);
    const { collects } = await harness.captured();
    expect(collects.map((c) => c.transport)).toEqual(['fetch', 'beacon']);
    const [viaFetch, viaBeacon] = collects;
    expect(viaBeacon?.payload.payloadId).toBe(viaFetch?.payload.payloadId);
    expect([viaFetch?.payload.attempt, viaBeacon?.payload.attempt]).toEqual([1, 2]);
    expect(viaBeacon?.duplicate).toBe(true);
    expect(viaBeacon?.gzip).toBe(true);
  });

  test('a reload reuses the payloadId of an unacknowledged payload', async ({ harness, page }) => {
    // Three fetches fail with 503; the id stays pending in sessionStorage until acknowledged.
    await harness.configure({ collectStatus: 503 });
    await harness.openCollect({ contexts: 'off' });
    const first = await harness.outcome();
    expect(first.status).toBe('unacknowledged');
    await harness.configure({ collectStatus: 0 });
    await page.reload();
    const second = await harness.outcome();
    expect(second.status).toBe('sent');
    expect(second.payloadId).toBe(first.payloadId);
    const { collects } = await harness.captured();
    expect(new Set(collects.map((c) => c.payload.payloadId))).toEqual(new Set([first.payloadId]));
    // fetch 1–3, the pagehide beacon of the reload (4), then the new page's fetch (5).
    expect(collects.map((c) => c.payload.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(collects.map((c) => c.transport)).toEqual([
      'fetch',
      'fetch',
      'fetch',
      'beacon',
      'fetch',
    ]);
  });
});
