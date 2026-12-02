import type { PersistenceAuditRaw } from '../../../src/collectors/storage/persistence-audit.js';
import { expect, test } from '../harness.js';

test.describe('storage.persistence-audit (S1)', () => {
  test('finds its id again and never respawns a cleared store', async ({ harness, page }) => {
    await harness.open();
    const audit = async () =>
      (await harness.run({ ids: ['storage.persistence-audit'] })).results[0]
        ?.raw as PersistenceAuditRaw;

    const first = await audit();
    expect(first.written).toMatch(/^[0-9a-f]{32}$/);
    const second = await audit();
    expect(second.written).toBeNull();
    expect(second.found.localStorage).toBe(first.written);
    expect(second.found.indexedDB).toBe(first.written);

    await page.evaluate(() => localStorage.removeItem('nunchi:audit'));
    const third = await audit();
    expect(third.found.localStorage).toBeNull();
    expect(third.found.indexedDB).toBe(first.written);
    expect(third.written).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('nunchi:audit'))).toBeNull();
    await harness.expectClean();
  });
});
