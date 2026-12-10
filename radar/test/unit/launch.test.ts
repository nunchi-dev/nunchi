/**
 * Browser launch and relaunch (review findings radar-6 and radar-8), without a browser.
 */

import { describe, expect, it } from 'vitest';
import { BrowserPool } from '../../src/browser-pool.ts';
import { DEAD_PROXY, launchOptions, visitAll } from '../../src/crawl.ts';

describe('launch options', () => {
  it('runs Chromium with its sandbox unless it is turned off explicitly', () => {
    expect(launchOptions({ headless: true }).chromiumSandbox).toBe(true);
    expect(launchOptions({ headless: true, sandbox: true }).chromiumSandbox).toBe(true);
    expect(launchOptions({ headless: true, sandbox: false }).chromiumSandbox).toBe(false);
    // Extra launch options cannot turn it off behind the flag's back.
    expect(
      launchOptions({ headless: true, launch: { chromiumSandbox: false } }).chromiumSandbox,
    ).toBe(true);
  });

  it('sends traffic outside a visit to a dead proxy that also covers loopback', () => {
    const options = launchOptions({
      headless: true,
      launch: { args: ['--extra'], proxy: { server: 'http://example.test:3128' } },
    });
    expect(options.proxy).toEqual(DEAD_PROXY);
    expect(DEAD_PROXY.bypass).toBe('<-loopback>');
    expect(options.args).toEqual([
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--extra',
    ]);
  });
});

class FakeBrowser {
  connected = true;
  closed = false;
  isConnected(): boolean {
    return this.connected;
  }
  async close(): Promise<void> {
    this.closed = true;
    this.connected = false;
  }
}

describe('browser pool', () => {
  it('launches one replacement for workers that find the browser gone at the same time', async () => {
    const launched: FakeBrowser[] = [];
    const pool = new BrowserPool(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const browser = new FakeBrowser();
      launched.push(browser);
      return browser;
    });
    const first = await pool.get();
    expect(await pool.get()).toBe(first);
    first.connected = false; // the browser crashed
    const replacements = await Promise.all([pool.get(), pool.get(), pool.get(), pool.get()]);
    expect(new Set(replacements).size).toBe(1);
    expect(pool.launches).toBe(2);
    await pool.closeAll();
    expect(launched.every((b) => b.closed)).toBe(true);
  });

  it('retries a failed launch on the next request', async () => {
    let attempts = 0;
    const pool = new BrowserPool(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('launch failed');
      return new FakeBrowser();
    });
    await expect(pool.get()).rejects.toThrow('launch failed');
    expect((await pool.get()).isConnected()).toBe(true);
    expect(attempts).toBe(2);
  });
});

describe('visitAll', () => {
  it('keeps a record for a visit that throws and goes on with the list', async () => {
    const targets = [1, 2, 3, 4, 5].map((rank) => ({
      rank,
      domain: `s${rank}.test`,
      url: `http://s${rank}.test/`,
    }));
    let running = 0;
    let peak = 0;
    const records = await visitAll(
      targets,
      2,
      async (target) => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        if (target.rank === 2) throw new Error('browser has been closed');
        return `${target.domain} ok`;
      },
      async (target, error) => `${target.domain} error: ${(error as Error).message}`,
    );
    expect(records.sort()).toEqual([
      's1.test ok',
      's2.test error: browser has been closed',
      's3.test ok',
      's4.test ok',
      's5.test ok',
    ]);
    expect(peak).toBe(2);
  });
});
