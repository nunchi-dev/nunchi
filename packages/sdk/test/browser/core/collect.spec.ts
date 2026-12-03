import { createHash } from 'node:crypto';
import { stableStringify } from '../../../src/core/stable.js';
import { activateOnFirstInput, expect, test } from '../harness.js';

// End-to-end runs of collect() against the mock ingest server: plan, payload envelope, and the
// duplicate-collection layers the SDK owns (docs/specs/dedup.md, layers 1–3).

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * A plan with one small signal, for the tests of the pagehide beacon and of the resend by a later
 * page. Both apply to payloads below the browsers' 64 KiB beacon quota and the 256 KiB kept copy
 * (transport.ts, pending.ts); a full run of every registered collector carries blobs (audio PCM,
 * images) and is larger than both, whichever collectors a branch registers.
 */
const SMALL_PLAN = { mode: 'full', reason: 'new-browser', collect: ['env.navigator'] };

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
    await harness.configure({ collectDelayMs: 5000, plan: SMALL_PLAN });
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

  test('a later page resends an unacknowledged payload unchanged and collects under a new id', async ({
    harness,
  }) => {
    // Review finding sdk-core-4. Three fetches fail with 503 (the mock stores the payload anyway,
    // as a server whose answers are lost would); the payload stays pending in sessionStorage.
    await harness.configure({ collectStatus: 503, plan: SMALL_PLAN });
    await harness.openCollect({ contexts: 'off' });
    const first = await harness.outcome();
    expect(first.status).toBe('unacknowledged');
    await harness.configure({ collectStatus: 0 });
    // The next page of the tab, with its own page nonce as the server issues one per page.
    await harness.openCollect({ contexts: 'off', nonce: 'n_test_nonce_0002' });
    const second = await harness.outcome();
    expect(second.status).toBe('sent');
    expect(second.payloadId).not.toBe(first.payloadId);
    await expect
      .poll(async () => (await harness.captured()).collects.length, { timeout: 15_000 })
      .toBe(6);
    const { collects } = await harness.captured();
    const ofFirst = collects.filter((c) => c.payload.payloadId === first.payloadId);
    // fetch 1–3, the pagehide beacon (4), then the resend from the new page (5), unchanged.
    expect(ofFirst.map((c) => c.payload.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(ofFirst.map((c) => c.transport)).toEqual(['fetch', 'fetch', 'fetch', 'beacon', 'fetch']);
    const strip = (c: (typeof ofFirst)[number]) => ({ ...c.payload, attempt: 0 });
    expect(strip(ofFirst[4] as (typeof ofFirst)[number])).toEqual(
      strip(ofFirst[0] as (typeof ofFirst)[number]),
    );
    const ofSecond = collects.filter((c) => c.payload.payloadId === second.payloadId);
    expect(ofSecond.map((c) => [c.payload.nonce, c.duplicate])).toEqual([
      ['n_test_nonce_0002', false],
    ]);
    expect(collects.every((c) => c.answered !== 409)).toBe(true);
  });

  test('follow-up payloads chain the nonces the answers hand over', async ({ harness, page }) => {
    // Review finding sdk-core-1: the main payload consumes the page nonce; a consent payload
    // must use the nonce of the previous answer, and the next one the nonce of its own answer.
    await harness.openCollect({ contexts: 'off' });
    expect((await harness.outcome()).status).toBe('sent');
    const consent = () =>
      page.evaluate(async () => {
        const sdk = (window as unknown as { __nunchiSdk: typeof import('../../../src/index.js') })
          .__nunchiSdk;
        const options = (
          window as unknown as { __nunchiOptions: Parameters<typeof sdk.collect>[0] }
        ).__nunchiOptions;
        const outcome = await sdk.collectAfterConsent({ ...options, consentTier: 'T3' });
        return { status: outcome.status, nonce: outcome.ack?.nonce ?? null };
      });
    const [a, b] = await Promise.all([consent(), consent()]);
    expect([a.status, b.status]).toEqual(['sent', 'sent']);
    const { collects } = await harness.captured();
    expect(collects.map((c) => c.payload.nonce)).toEqual([
      'n_test_nonce_0001',
      'n_followup_0001',
      'n_followup_0002',
    ]);
    expect(collects.every((c) => c.answered === 200 && !c.duplicate)).toBe(true);
  });

  test('a full session: the payload goes to the session POST /session starts', async ({
    harness,
    page,
    context,
    baseURL,
  }) => {
    // Review finding contracts-api-r2-1: 413 session-full had no way out. The mock finds the
    // session by its cookie, as ingest does, and starts the one the test names.
    const origin = new URL(baseURL ?? 'http://localhost:4317').origin;
    const next = { sid: `${harness.sid}_next`.slice(0, 120), nonce: 'n_next_session_0001' };
    await context.addCookies([{ name: 'nunchi_sid', value: harness.sid, url: origin }]);
    await harness.configure({ sessionFull: true, nextSession: next, plan: SMALL_PLAN });
    await harness.openCollect({ contexts: 'off' });
    const outcome = await harness.outcome();
    expect(outcome.status).toBe('sent');
    expect(outcome.sid).toBe(next.sid);
    const refused = (await harness.captured()).collects;
    expect(refused.map((c) => [c.payload.sid, c.answered])).toEqual([[harness.sid, 413]]);
    const moved = await page.request.get(
      `${origin}/__test/requests?sid=${encodeURIComponent(next.sid)}`,
    );
    const stored = ((await moved.json()) as Awaited<ReturnType<typeof harness.captured>>).collects;
    expect(stored.map((c) => [c.payload.sid, c.payload.nonce, c.answered])).toEqual([
      [next.sid, next.nonce, 200],
    ]);
    expect(stored[0]?.payload.payloadId).toBe(outcome.payloadId);
    expect(stored[0]?.payload.payloadId).not.toBe(refused[0]?.payload.payloadId);
  });

  test('a navigation during the interaction window still delivers the interaction snapshot', async ({
    harness,
    page,
  }) => {
    // Review finding sdk-core-3: the interaction payload was assembled asynchronously only after
    // the window closed, so a navigation lost it. While the window is open, snapshots of the
    // observing collectors are armed as the pagehide beacon.
    await harness.openCollect({ contexts: 'off', tier: 'T2', interaction: '20000', autorun: '0' });
    await page.evaluate(() => {
      const w = window as unknown as {
        __nunchiSdk: typeof import('../../../src/index.js');
        __nunchiOptions: Parameters<typeof import('../../../src/index.js').collect>[0];
        __nunchiOutcome?: unknown;
      };
      let pointerDowns = 0;
      const observer = {
        id: 'behavior.pointer-dynamics',
        version: 1,
        tier: 'T2',
        stability: 'V',
        cost: 'cheap',
        contexts: ['window'],
        timeoutMs: 1000,
        observe() {
          addEventListener('pointerdown', () => {
            pointerDowns += 1;
          });
        },
        async collect() {
          return { pointerDowns };
        },
      } as const;
      void w.__nunchiSdk
        .collect({ ...w.__nunchiOptions, collectors: [observer] })
        .then((outcome) => {
          w.__nunchiOutcome = outcome;
        });
    });
    expect((await harness.outcome()).status).toBe('sent');
    await page.click('#button');
    // The first snapshot is armed half a second after the interaction; the window stays open.
    await page.waitForTimeout(1500);
    await page.goto('/harness.html');
    const beaconed = async () =>
      (await harness.captured()).collects.some((c) => c.transport === 'beacon');
    await expect.poll(beaconed).toBe(true);
    // A browser may still finish the left page's interaction phase after pagehide (WebKit does):
    // give it the time to resend before checking what was sent.
    await page.waitForTimeout(1000);
    const [main, ...interaction] = (await harness.captured()).collects;
    expect(main?.payload).toMatchObject({ mode: 'full', nonce: 'n_test_nonce_0001' });
    const beacon = interaction.find((c) => c.transport === 'beacon');
    expect(beacon?.payload).toMatchObject({
      mode: 'delta',
      nonce: 'n_followup_0001',
      signals: [{ id: 'behavior.pointer-dynamics', raw: { pointerDowns: 1 } }],
    });
    // Every send of the interaction payload carries the beaconed body: one body per payload id.
    // WebKit's resend with fetch can reach the server before the beacon, so the order is open.
    const body = (c: (typeof interaction)[number]) => ({ ...c.payload, attempt: 0 });
    for (const send of interaction) {
      expect(body(send)).toEqual(body(beacon as (typeof interaction)[number]));
    }
    expect(interaction.every((c) => c.answered === 200)).toBe(true);
  });

  test('a link clicked as the first interaction still delivers what was observed', async ({
    harness,
    page,
  }) => {
    // Review round 2 of sdk-core-3: the first snapshot came half a second after the first
    // interaction, but a link takes the page away within a few hundred milliseconds. The window
    // opens at the click (the page reports activation as a real page load does) and the snapshot
    // is taken at once, with what was observed since load.
    await activateOnFirstInput(page);
    await harness.openCollect({ contexts: 'off', tier: 'T2', interaction: '20000', autorun: '0' });
    await page.evaluate(() => {
      const w = window as unknown as {
        __nunchiSdk: typeof import('../../../src/index.js');
        __nunchiOptions: Parameters<typeof import('../../../src/index.js').collect>[0];
        __nunchiOutcome?: unknown;
      };
      let pointerDowns = 0;
      let wheels = 0;
      const observer = {
        id: 'behavior.pointer-dynamics',
        version: 1,
        tier: 'T2',
        stability: 'V',
        cost: 'cheap',
        contexts: ['window'],
        timeoutMs: 1000,
        observe() {
          addEventListener('pointerdown', () => {
            pointerDowns += 1;
          });
          addEventListener('wheel', () => {
            wheels += 1;
          });
        },
        async collect() {
          return { pointerDowns, wheels };
        },
      } as const;
      void w.__nunchiSdk
        .collect({ ...w.__nunchiOptions, collectors: [observer] })
        .then((outcome) => {
          w.__nunchiOutcome = outcome;
        });
    });
    expect((await harness.outcome()).status).toBe('sent');
    await page.mouse.move(40, 40);
    await page.mouse.wheel(0, 120); // observed, but not an interaction: the window stays shut
    await page.click('#button');
    // The next page answers after 200 ms, as a navigation over a network does.
    await page.goto('/harness.html?delay=200');
    const beaconed = async () =>
      (await harness.captured()).collects.some((c) => c.transport === 'beacon');
    await expect.poll(beaconed).toBe(true);
    const interaction = (await harness.captured()).collects.find((c) => c.transport === 'beacon');
    expect(interaction?.payload).toMatchObject({
      mode: 'delta',
      nonce: 'n_followup_0001',
      signals: [{ id: 'behavior.pointer-dynamics', raw: { pointerDowns: 1, wheels: 1 } }],
    });
    expect(interaction?.answered).toBe(200);
  });
});
