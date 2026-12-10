/**
 * The crawl's browser. When it has crashed, the next worker that needs it launches a new one, and
 * workers that ask at the same time share that launch. Every browser launched is closed at the end.
 */

export interface PooledBrowser {
  isConnected(): boolean;
  close(): Promise<void>;
}

export class BrowserPool<B extends PooledBrowser> {
  private readonly launcher: () => Promise<B>;
  private readonly launched: B[] = [];
  private current: Promise<B> | undefined;

  constructor(launcher: () => Promise<B>) {
    this.launcher = launcher;
  }

  /** A connected browser: the current one, or a new one launched once for all callers. */
  async get(): Promise<B> {
    const pending = this.current;
    if (pending) {
      const browser = await pending.catch(() => undefined);
      if (browser?.isConnected()) return browser;
      // Another caller replaced it while this one waited: use that launch.
      if (this.current !== pending) return this.get();
    }
    const launch = this.launcher().then((browser) => {
      this.launched.push(browser);
      return browser;
    });
    this.current = launch;
    return launch;
  }

  /** How many browsers were launched. */
  get launches(): number {
    return this.launched.length;
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.launched.map((browser) => browser.close().catch(() => undefined)));
  }
}
