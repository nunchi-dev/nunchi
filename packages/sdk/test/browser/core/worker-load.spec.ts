import { expect, test } from '../harness.js';

// Container check (nunchi-review/컨테이너-PC확인-결과.md): over a 3G connection the context limit
// of 3 s also counted the download of the worker's and the iframe's scripts, and the payload lost
// their results. The download now has a limit of its own.
test('a slow download of the worker and iframe scripts costs none of their results', async ({
  harness,
}) => {
  let delayed = 0;
  await harness.page
    .context()
    .route(/\/sdk\/(workers\/worker|iframe\/probe)\.js/, async (route) => {
      delayed++;
      // Most of the 3 s collection limit, as a 3G download of the bundled worker takes.
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await route.continue();
    });
  await harness.openCollect({ contextTimeout: '3000' });
  const outcome = await harness.outcome();
  const results = (outcome.report?.results ?? []).filter((r) =>
    ['worker', 'sharedworker', 'iframe'].includes(r.ctx ?? ''),
  );
  expect(delayed).toBeGreaterThan(0);
  expect(results.length).toBeGreaterThan(0);
  expect(results.filter((r) => !r.ok).map((r) => [r.ctx, r.id, r.err?.message])).toEqual([]);
});
