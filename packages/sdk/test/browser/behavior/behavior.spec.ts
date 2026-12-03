import type { Page } from '@playwright/test';
import { expect, type Harness, test } from '../harness.js';

/**
 * Test-only: Playwright's evaluate calls count as user gestures, so a page reports user activation
 * shortly after load and the interaction window opens before the test types anything (under load
 * it can close before). Report what a real page load reports instead: no activation until the
 * first trusted input, which then opens the window.
 */
async function activateOnFirstInput(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let active = false;
    for (const type of ['pointerdown', 'keydown', 'touchend']) {
      addEventListener(
        type,
        (event) => {
          if (event.isTrusted) active = true;
        },
        { capture: true },
      );
    }
    const state = {
      get hasBeenActive() {
        return active;
      },
      get isActive() {
        return active;
      },
    };
    Object.defineProperty(Navigator.prototype, 'userActivation', {
      configurable: true,
      get: () => state,
    });
  });
}

interface PayloadSignal {
  id: string;
  ctx: string;
  ok: boolean;
  raw: Record<string, unknown>;
  blobRefs?: string[];
}

interface PayloadBlob {
  ref: string;
  data: string;
}

function decodeRows(base64: string, columns: number): number[][] {
  const bytes = Buffer.from(base64, 'base64');
  const values = new Float64Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8);
  const rows: number[][] = [];
  for (let i = 0; i < values.length; i += columns) rows.push([...values.subarray(i, i + columns)]);
  return rows;
}

test.describe('interaction phase (T2: K1–K5, H1, H3)', () => {
  test('waits for a trusted interaction, then sends behaviour in a follow-up payload', async ({
    harness,
    page,
  }) => {
    await activateOnFirstInput(page);
    // The observation window starts at the first trusted interaction; everything below fits in it.
    await harness.openCollect({ tier: 'T2', interaction: '8000', contexts: 'off' });
    const main = await harness.outcome();
    expect(main.status).toBe('sent');
    // Nothing interaction-based ran in the main payload.
    expect(main.report?.results.some((r) => r.id.startsWith('behavior.'))).toBe(false);

    await page.mouse.move(20, 20);
    await page.mouse.move(200, 120, { steps: 12 });
    await page.mouse.click(200, 120);
    await page.click('#typing');
    await page.keyboard.type('nunchi 2026', { delay: 15 });
    await page.mouse.wheel(0, 240);

    await page.waitForFunction(() => window.__nunchiInteraction !== undefined, undefined, {
      timeout: 20_000,
    });
    const { collects } = await harness.captured();
    expect(collects).toHaveLength(2);
    const follow = collects[1]?.payload as {
      mode: string;
      payloadId: string;
      planId: string;
      envDigest: string;
      signals: PayloadSignal[];
      blobs?: PayloadBlob[];
    };
    const first = collects[0]?.payload as { payloadId: string; planId: string; envDigest: string };
    expect(follow.mode).toBe('delta');
    expect(follow.payloadId).not.toBe(first.payloadId);
    expect(follow.planId).toBe(first.planId);
    expect(follow.envDigest).toBe(first.envDigest);
    const ids = follow.signals.map((s) => s.id).sort();
    expect(ids).toEqual(
      expect.arrayContaining([
        'behavior.keystroke-timing',
        'behavior.page-activity',
        'behavior.pointer-dynamics',
        'behavior.scroll',
        'hw.pointer',
      ]),
    );
    for (const signal of follow.signals) {
      expect(signal.ok, `${signal.id}`).toBe(true);
    }
    // Review finding sdk-engine-hw-storage-3: needing user activation defers hw.motion-sensors to
    // this phase instead of skipping it in the main payload.
    const mainPayload = collects[0]?.payload as
      | { skipped?: Array<{ id: string; reason: string }> }
      | undefined;
    const mainSkipped = mainPayload?.skipped ?? [];
    expect(mainSkipped.find((s) => s.id === 'hw.motion-sensors')?.reason).not.toBe(
      'user-activation',
    );
    if (await page.evaluate(() => typeof DeviceMotionEvent === 'function')) {
      expect(ids).toContain('hw.motion-sensors');
    }

    const keys = follow.signals.find((s) => s.id === 'behavior.keystroke-timing');
    expect(keys?.raw.keydowns).toBe(11);
    const blob = follow.blobs?.find((b) => b.ref === keys?.raw.events);
    expect(blob).toBeDefined();
    const columns = keys?.raw.columns as string[];
    expect(columns).not.toContain('key');
    expect(columns).not.toContain('code');
    const rows = decodeRows(blob?.data ?? '', columns.length);
    const classIndex = columns.indexOf('keyClass');
    // "nunchi 2026": letters (1), a space (3) and digits (2): classes only, never the keys.
    expect(new Set(rows.map((row) => row[classIndex]))).toEqual(new Set([1, 2, 3]));
    expect(JSON.stringify(collects[1]?.payload)).not.toContain('nunchi 2026');

    const pointer = follow.signals.find((s) => s.id === 'behavior.pointer-dynamics');
    expect(pointer?.raw.rows as number).toBeGreaterThan(5);
    const scroll = follow.signals.find((s) => s.id === 'behavior.scroll');
    expect(scroll?.raw.rows as number).toBeGreaterThan(0);
    const activity = follow.signals.find((s) => s.id === 'behavior.page-activity');
    expect(activity?.raw.firstInteractionType).toBe('pointerdown');
    await harness.expectClean();
  });

  test('sends no interaction payload without T2 consent', async ({ harness, page }) => {
    await harness.openCollect({ tier: 'T1', interaction: '200', contexts: 'off' });
    await harness.outcome();
    await page.mouse.click(30, 30);
    await page.keyboard.type('abc');
    await page.waitForTimeout(800);
    const { collects } = await harness.captured();
    expect(collects).toHaveLength(1);
    const skipped = (collects[0]?.payload.skipped ?? []) as Array<{ id: string; reason: string }>;
    expect(skipped.find((s) => s.id === 'behavior.keystroke-timing')?.reason).toBe('consent');
  });

  // Review finding sdk-engine-hw-storage-2: a window listener sees key events from inside a shadow
  // root with the host as their target, so the filter must look at the real target and must not
  // record when a closed root hides it.
  const keysOfFollowUp = async (harness: Harness) => {
    const { collects } = await harness.captured();
    const follow = collects[1]?.payload as { signals: PayloadSignal[] } | undefined;
    const keys = follow?.signals.find((s) => s.id === 'behavior.keystroke-timing');
    const activity = follow?.signals.find((s) => s.id === 'behavior.page-activity');
    const counts = activity?.raw.eventCounts as Record<string, { trusted: number }> | undefined;
    return {
      keydowns: keys?.raw.keydowns,
      rows: keys?.raw.rows,
      counted: counts?.keydown?.trusted,
    };
  };

  test('records nothing typed into secret fields, also inside shadow roots', async ({
    harness,
    page,
  }) => {
    await activateOnFirstInput(page);
    await harness.openCollect({ tier: 'T2', interaction: '8000', contexts: 'off' });
    expect((await harness.outcome()).status).toBe('sent');
    await page.evaluate(() => {
      const fields: Record<string, HTMLElement> = {};
      const input = (type: string, autocomplete?: string) => {
        const element = document.createElement('input');
        element.type = type;
        if (autocomplete) element.setAttribute('autocomplete', autocomplete);
        return element;
      };
      const hosted = (tag: string, mode: 'open' | 'closed') => {
        const host = document.createElement(tag);
        const field = input('password');
        host.attachShadow({ mode }).appendChild(field);
        document.body.appendChild(host);
        return field;
      };
      fields.light = document.body.appendChild(input('password'));
      fields.otp = document.body.appendChild(input('text', 'one-time-code'));
      fields.card = document.body.appendChild(input('text', 'cc-number'));
      fields.open = hosted('x-open-field', 'open');
      fields.closed = hosted('x-closed-field', 'closed');
      fields.closedDiv = hosted('div', 'closed');
      // Review round 2: editable regions and prefixed elements around a closed root.
      const closedIn = (host: Element, parent: Element) => {
        const field = input('password');
        host.attachShadow({ mode: 'closed' }).appendChild(field);
        parent.appendChild(host);
        return field;
      };
      const editable = document.body.appendChild(document.createElement('div'));
      editable.contentEditable = 'true';
      fields.inEditable = closedIn(document.createElement('x-editable-field'), editable);
      const editableHost = document.createElement('div');
      editableHost.contentEditable = 'true';
      fields.editableHost = closedIn(editableHost, document.body);
      fields.prefixed = closedIn(
        document.createElementNS('http://www.w3.org/1999/xhtml', 'x:div'),
        document.body,
      );
      fields.designMode = closedIn(document.createElement('x-design-field'), document.body);
      (window as unknown as { __fields: typeof fields }).__fields = fields;
    });
    const secret = ['light', 'otp', 'card', 'open', 'closed', 'closedDiv'];
    for (const name of [...secret, 'inEditable', 'editableHost', 'prefixed', 'designMode']) {
      if (name === 'designMode') await page.evaluate(() => (document.designMode = 'on'));
      await page.evaluate(
        (field) =>
          (window as unknown as { __fields: Record<string, HTMLElement> }).__fields[field]?.focus(),
        name,
      );
      await page.keyboard.type('Summer2026!', { delay: 5 });
      if (name === 'designMode') await page.evaluate(() => (document.designMode = 'off'));
    }
    await page.click('#typing');
    await page.keyboard.type('ok', { delay: 5 });
    await page.waitForFunction(() => window.__nunchiInteraction !== undefined, undefined, {
      timeout: 20_000,
    });
    // Only the two keys typed into the ordinary text field are recorded and counted.
    expect(await keysOfFollowUp(harness)).toEqual({ keydowns: 2, rows: 4, counted: 2 });
    await harness.expectClean();
  });

  test('records nothing while focus is inside a closed shadow root of the body', async ({
    harness,
    page,
  }) => {
    await activateOnFirstInput(page);
    await harness.openCollect({ tier: 'T2', interaction: '6000', contexts: 'off' });
    expect((await harness.outcome()).status).toBe('sent');
    await page.keyboard.press('ArrowDown'); // nothing focused: the body is a known target
    await page.evaluate(() => {
      const root = document.body.attachShadow({ mode: 'closed' });
      root.appendChild(document.createElement('slot'));
      const field = document.createElement('input');
      field.type = 'password';
      root.appendChild(field);
      field.focus();
    });
    await page.keyboard.type('Summer2026!', { delay: 5 });
    await page.waitForFunction(() => window.__nunchiInteraction !== undefined, undefined, {
      timeout: 20_000,
    });
    expect(await keysOfFollowUp(harness)).toEqual({ keydowns: 1, rows: 2, counted: 1 });
  });
});
