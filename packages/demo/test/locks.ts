/** Gives the test the Web Locks of a browser, as its tabs share them; jsdom has none. */
export function stubLocks(): void {
  let last: Promise<unknown> = Promise.resolve();
  const request = (
    _name: string,
    { signal }: { readonly signal: AbortSignal },
    work: () => Promise<void>,
  ) => {
    const turn = last;
    const ended = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason));
    });
    const granted = Promise.race([turn, ended]).then(work);
    last = Promise.allSettled([turn, granted]);
    return granted;
  };
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
}

/** A browser without Web Locks, or one that refuses them. */
export function removeLocks(value?: object): void {
  Object.defineProperty(navigator, 'locks', { value, configurable: true });
}
