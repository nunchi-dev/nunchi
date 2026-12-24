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
      // Longer than the 3 s collection limit on its own (a 3G download of the bundled worker took
      // 2–4 s in the container check). The test server's worker is unbundled, and its 107 modules
      // take WebKit more time after this one, so the load limit here is longer than the default.
      await new Promise((resolve) => setTimeout(resolve, 3500));
      await route.continue();
    });
  await harness.openCollect({ contextTimeout: '3000', contextLoadTimeout: '10000' });
  const outcome = await harness.outcome();
  const results = (outcome.report?.results ?? []).filter((r) =>
    ['worker', 'sharedworker', 'iframe'].includes(r.ctx ?? ''),
  );
  expect(delayed).toBeGreaterThan(0);
  expect(results.length).toBeGreaterThan(0);
  expect(results.filter((r) => !r.ok).map((r) => [r.ctx, r.id, r.err?.message])).toEqual([]);
});

// Review of #131: an iframe whose probe script cannot load says nothing, so the run waited for the
// whole load limit. It now ends three seconds after the frame's load.
test('an iframe probe that fails to load ends soon after the frame loads', async ({ harness }) => {
  await harness.page
    .context()
    .route(/\/sdk\/iframe\/probe\.js/, (route) => route.fulfill({ status: 404, body: '' }));
  await harness.openCollect({ contextTimeout: '3000', contextLoadTimeout: '10000' });
  const outcome = await harness.outcome();
  const iframe = (outcome.report?.results ?? []).filter((r) => r.ctx === 'iframe');
  expect(iframe.length).toBeGreaterThan(0);
  expect(iframe.map((r) => r.err?.name)).toEqual(iframe.map(() => 'NetworkError'));
  // Well before the 10 s load limit: three seconds after the frame's load.
  for (const result of iframe) {
    expect(result.err?.message).toBe(
      'iframe probe did not say it was ready within 3000 ms of load',
    );
    expect(result.ms).toBeLessThan(8000);
  }
});
