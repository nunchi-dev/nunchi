import { afterEach, describe, expect, it, vi } from 'vitest';
import { type VisitNews, visitChannel } from '../src/visits.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('what the tabs tell one another', () => {
  it.each(['stop', 'deleted'] as const)('is heard in the others: %s', async (news) => {
    const [here, there] = [visitChannel(), visitChannel()];
    const heard = { here: [] as VisitNews[], there: [] as VisitNews[] };
    const unlisten = [
      here?.listen((what) => heard.here.push(what)),
      there?.listen((what) => heard.there.push(what)),
    ];
    const other = new BroadcastChannel('nunchi-demo');
    try {
      other.postMessage('something else');
      here?.tell(news);
      await vi.waitFor(() => expect(heard.there).toEqual([news]));
      expect(heard.here).toEqual([]);
    } finally {
      for (const stop of unlisten) stop?.();
      other.close();
    }
  });

  // Firefox with all cookies blocked: the page must start all the same.
  it.each([
    ['the browser has no channels', undefined],
    [
      'it has them and refuses',
      class {
        constructor() {
          throw new DOMException('The operation is insecure.', 'SecurityError');
        }
      },
    ],
  ])('is nothing when %s', (_name, value) => {
    vi.stubGlobal('BroadcastChannel', value);
    expect(visitChannel()).toBeUndefined();
  });
});
