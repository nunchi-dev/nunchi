import type { Page } from '@playwright/test';
import {
  type PersistenceAuditRaw,
  RESEARCH_CONTRIBUTION,
} from '../../../src/collectors/storage/persistence-audit.js';
import { expect, test } from '../harness.js';

/** Everything the page's origin holds in the four audited stores. */
async function storageContents(page: Page) {
  return page.evaluate(async () => {
    const listOpfs = async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const names: string[] = [];
        for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) {
          names.push(name);
        }
        return names;
      } catch {
        return null; // OPFS unavailable in this engine
      }
    };
    const databases = indexedDB.databases
      ? (await indexedDB.databases()).map((db) => db.name ?? '')
      : null;
    return {
      localStorage: Object.keys(localStorage),
      indexedDB: databases,
      caches: await caches.keys(),
      opfs: await listOpfs(),
    };
  });
}

const nothingKept = (contents: Awaited<ReturnType<typeof storageContents>>) => ({
  localStorage: contents.localStorage.filter((key) => key.startsWith('nunchi:audit')),
  indexedDB: (contents.indexedDB ?? []).filter((name) => name === 'nunchi-audit'),
  caches: contents.caches.filter((name) => name === 'nunchi-audit'),
  opfs: (contents.opfs ?? []).filter((name) => name === 'nunchi-audit.txt'),
});

test.describe('storage.persistence-audit (S1)', () => {
  test('clearPersistenceAudit removes the kept id from every store, without a request', async ({
    harness,
    page,
  }) => {
    await harness.open();
    const report = await harness.run({
      ids: ['storage.persistence-audit'],
      grantedPermissions: [RESEARCH_CONTRIBUTION],
    });
    const raw = report.results[0]?.raw as PersistenceAuditRaw | undefined;
    expect(raw?.written).toMatch(/^[0-9a-f]{32}$/);
    expect(nothingKept(await storageContents(page)).localStorage).toEqual(['nunchi:audit']);
    const requestsBefore = harness.requests.length;
    const errors = await page.evaluate(async () => {
      const sdk = (window as unknown as { __nunchiSdk: typeof import('../../../src/index.js') })
        .__nunchiSdk;
      return sdk.clearPersistenceAudit();
    });
    // Only a store the audit could not reach either fails (Playwright's WebKit cannot open OPFS);
    // nothing was kept there.
    expect(Object.keys(errors).sort()).toEqual(Object.keys(raw?.errors ?? {}).sort());
    expect(nothingKept(await storageContents(page))).toEqual({
      localStorage: [],
      indexedDB: [],
      caches: [],
      opfs: [],
    });
    expect(harness.requests.slice(requestsBefore)).toEqual([]);
    await harness.expectClean();
  });

  test('keeps no identifier without the research-contribution grant', async ({ harness, page }) => {
    await harness.open();
    const before = await storageContents(page);
    // The default collection (T1, no grant) only probes the stores.
    const report = await harness.run({ ids: ['storage.persistence-audit'] });
    const raw = report.results[0]?.raw as PersistenceAuditRaw;
    expect(raw).toMatchObject({ mode: 'probe', found: null, written: null });
    expect(raw.writable?.localStorage).toBe(true);
    expect(raw.writable?.indexedDB).toBe(true);
    // Nothing the audit touched is left behind, and no other key appeared.
    const after = await storageContents(page);
    expect(nothingKept(after)).toEqual({ localStorage: [], indexedDB: [], caches: [], opfs: [] });
    expect(after).toEqual(before);
    await harness.expectClean();
  });

  test('with the grant, finds its id again and never respawns a cleared store', async ({
    harness,
    page,
  }) => {
    await harness.open();
    const audit = async (grantedPermissions: string[] = [RESEARCH_CONTRIBUTION]) =>
      (await harness.run({ ids: ['storage.persistence-audit'], grantedPermissions })).results[0]
        ?.raw as PersistenceAuditRaw;

    const first = await audit();
    expect(first.mode).toBe('audit');
    expect(first.written).toMatch(/^[0-9a-f]{32}$/);
    const second = await audit();
    expect(second.written).toBeNull();
    expect(second.found?.localStorage).toBe(first.written);
    expect(second.found?.indexedDB).toBe(first.written);

    await page.evaluate(() => localStorage.removeItem('nunchi:audit'));
    const third = await audit();
    expect(third.found?.localStorage).toBeNull();
    expect(third.found?.indexedDB).toBe(first.written);
    expect(third.written).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('nunchi:audit'))).toBeNull();

    // Once the grant is gone (opt-out), the next run removes the id from every store.
    const probe = await audit([]);
    expect(probe.mode).toBe('probe');
    expect(JSON.stringify(probe)).not.toContain(first.written as string);
    expect(nothingKept(await storageContents(page))).toEqual({
      localStorage: [],
      indexedDB: [],
      caches: [],
      opfs: [],
    });
    await harness.expectClean();
  });
});
