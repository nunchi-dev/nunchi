import { describe, expect, it } from 'vitest';
import type { Collector } from '../../src/core/types.js';
import { answer, type RunProgress, type RunRequest } from '../../src/workers/protocol.js';

const collector = (id: Collector['id'], collect: Collector['collect']): Collector => ({
  id,
  version: 1,
  tier: 'T1',
  stability: 'S',
  cost: 'cheap',
  contexts: ['worker'],
  timeoutMs: 1000,
  collect,
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('answer', () => {
  const list = [
    collector('env.intl', async () => {
      await wait(40);
      return 'slow';
    }),
    collector('env.navigator', async () => 'fast'),
    { ...collector('env.storage', async () => 'never'), supports: () => false },
    collector('env.hardware', async ({ attachBlob }) =>
      attachBlob({ mediaType: 'x/y', data: new Uint8Array([1, 2, 3]) }),
    ),
    collector('env.screen', async () => 'not requested'),
  ];
  const request: RunRequest = {
    type: 'nunchi:run',
    id: 'r1',
    consentTier: 'T1',
    grantedPermissions: [],
    ids: ['env.intl', 'env.navigator', 'env.storage', 'env.hardware'],
  };

  it('posts what it skips and then each result as soon as it is there, with its blobs', async () => {
    const posted: RunProgress[] = [];
    const response = await answer(request, 'worker', (progress) => posted.push(progress), list);
    expect(posted[0]).toEqual({
      type: 'nunchi:skipped',
      id: 'r1',
      skipped: [{ id: 'env.storage', reason: 'unsupported' }],
    });
    const results = posted.slice(1).flatMap((p) => (p.type === 'nunchi:result' ? [p] : []));
    expect(results.map(({ result }) => result.id).sort()).toEqual([
      'env.hardware',
      'env.intl',
      'env.navigator',
    ]);
    // The slow one is first in the list and last to be posted.
    expect(results.at(-1)?.result).toMatchObject({ id: 'env.intl', ok: true, raw: 'slow' });
    const withBlob = results.find(({ result }) => result.id === 'env.hardware');
    expect(withBlob?.blobs.map(({ sha256 }) => sha256)).toEqual(withBlob?.result.blobRefs);
    expect(withBlob?.blobs).toHaveLength(1);
    // The report holds only what was not posted.
    expect(response).toEqual({
      type: 'nunchi:report',
      id: 'r1',
      report: {
        results: [],
        skipped: [{ id: 'env.storage', reason: 'unsupported' }],
        blobs: [],
      },
    });
  });

  // Review finding sdk-worker-partial-r2-1: started together, the collectors that work
  // synchronously all ended before the first result was posted.
  it('posts a finished result before the next collector starts', async () => {
    const log: string[] = [];
    const blocking = (id: Collector['id']) =>
      collector(id, async () => {
        log.push(`${id} starts`);
        return null;
      });
    const three = [blocking('env.intl'), blocking('env.navigator'), blocking('env.hardware')];
    const ids = three.map(({ id }) => id);
    await answer(
      { ...request, ids },
      'worker',
      (progress) => {
        if (progress.type === 'nunchi:result') log.push(`${progress.result.id} posted`);
      },
      three,
    );
    expect(log).toEqual(ids.flatMap((id) => [`${id} starts`, `${id} posted`]));
  });

  it('gives one report without post', async () => {
    const response = await answer(request, 'worker', undefined, list);
    if (response.type !== 'nunchi:report') throw new Error('expected a report');
    expect(response.report.results.map(({ id }) => id)).toEqual([
      'env.intl',
      'env.navigator',
      'env.hardware',
    ]);
    expect(response.report.blobs).toHaveLength(1);
  });
});
