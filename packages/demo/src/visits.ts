// What the open tabs of this browser, which share the visit, tell one another about it.

/** `stop`: its visitor asked to delete the visit; `deleted`: the server answered that. */
export type VisitNews = 'stop' | 'deleted';

export interface VisitChannel {
  /** Tells the other tabs. */
  tell(news: VisitNews): void;
  /** Calls `listener` with what the others tell, until the returned function is called. */
  listen(listener: (news: VisitNews) => void): () => void;
}

const NAME = 'nunchi-demo';
const MESSAGES: Readonly<Record<VisitNews, string>> = {
  stop: 'visit-stop',
  deleted: 'visit-deleted',
};

/**
 * The tabs of this browser, over a BroadcastChannel. Undefined where there is none to be had:
 * Firefox has the constructor also when it blocks all cookies, and throws then.
 */
export function visitChannel(): VisitChannel | undefined {
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(NAME);
  } catch {
    return undefined;
  }
  return {
    tell: (news) => channel.postMessage(MESSAGES[news]),
    listen(listener) {
      const onMessage = ({ data }: MessageEvent) => {
        for (const news of ['stop', 'deleted'] as const)
          if (data === MESSAGES[news]) listener(news);
      };
      channel.addEventListener('message', onMessage);
      return () => channel.removeEventListener('message', onMessage);
    },
  };
}
