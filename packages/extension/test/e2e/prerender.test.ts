/**
 * Prerendering in Chromium (review finding extension-docs-1). Chromium does not prerender in a tab
 * a debugger is attached to, as Playwright's are, so this starts the browser itself and attaches
 * to the extension's service worker only. Pages come from a loopback server; the browser runs
 * behind a dead proxy, which loopback addresses bypass.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHROMIUM_ARGS, DEAD_PROXY, packageRoot } from './harness.ts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, get: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await get().catch(() => undefined);
    if (value !== undefined) return value;
    await pause(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Attached {
  /** Runs an expression there, and waits for the promise it may give. */
  evaluate<T>(expression: string): Promise<T>;
  close(): void;
}

/** Attaches to a target of the browser's. */
async function attach(url: string): Promise<Attached> {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', reject);
  });
  let lastId = 0;
  return {
    close: () => socket.close(),
    evaluate: <T>(expression: string) =>
      new Promise<T>((resolve, reject) => {
        lastId += 1;
        const id = lastId;
        const onMessage = (event: MessageEvent) => {
          const answer = JSON.parse(String(event.data)) as {
            id?: number;
            result?: { result?: { value?: T }; exceptionDetails?: unknown };
          };
          if (answer.id !== id) return;
          socket.removeEventListener('message', onMessage);
          if (answer.result?.exceptionDetails) {
            reject(new Error(JSON.stringify(answer.result.exceptionDetails)));
          } else resolve(answer.result?.result?.value as T);
        };
        socket.addEventListener('message', onMessage);
        const params = { expression, awaitPromise: true, returnByValue: true };
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params }));
      }),
  };
}

/**
 * `a` prerenders `b`, and goes there once that is done. The main thread of `b` is busy, one long
 * task after another, until some time after its activation; its cross-site frame, which Chromium
 * loads only then, is not.
 */
const PAGES: Record<string, (port: number) => string> = {
  '/a.html':
    () => `<script type="speculationrules">{"prerender":[{"urls":["/b.html"],"eagerness":"immediate"}]}</script>
<script>setTimeout(() => { location.href = '/b.html'; }, 4000);</script>`,
  '/b.html': (port) => `<iframe src="http://127.0.0.1:${port}/frame.html"></iframe>
<script>
  const busy = () => {
    const end = performance.now() + 1500;
    while (performance.now() < end) {}
    const { activationStart } = performance.getEntriesByType('navigation')[0];
    if (activationStart > 0) document.title = 'was prerendered';
    if (performance.now() < (activationStart || Infinity) + 3000) setTimeout(busy, 0);
  };
  setTimeout(busy, 0);
</script>`,
  // Chromium's webNavigation says nothing of a javascript: or a blob: frame.
  '/frame.html': () => `<script src="/canvas-probe.js"></script>
<iframe id="js" src="javascript:''"></iframe>
<script>
  const probe = (document) => {
    const canvas = document.createElement('canvas');
    canvas.width = 220;
    canvas.getContext('2d').fillText('Cwm fjordbank', 2, 15);
    canvas.toDataURL();
  };
  setTimeout(() => probe(document.getElementById('js').contentDocument), 100);
  const blob = document.createElement('iframe');
  const code = '<script src="' + location.origin + '/canvas-probe.js"></' + 'script>';
  blob.src = URL.createObjectURL(new Blob([code], { type: 'text/html' }));
  document.body.append(blob);
</script>`,
};

interface Seen {
  type: string;
  url?: string;
  frameId?: number;
}

interface Stored {
  url: string;
  dropped: number;
  frames: string[];
  findings: { id: string }[];
  events: { doc: number }[];
}

describe('prerendering in Chromium', () => {
  let server: Server;
  let browser: ChildProcess;
  let profile: string;
  let worker: Attached;
  let port: number;

  beforeAll(async () => {
    const probe = await readFile(join(packageRoot, 'test/fixtures/site/canvas-probe.js'), 'utf8');
    server = createServer((request, response) => {
      const page = PAGES[request.url ?? ''];
      if (page) {
        response.setHeader('content-type', 'text/html');
        response.end(`<!doctype html><title>page</title><body>${page(port)}</body>`);
      } else if (request.url === '/canvas-probe.js') {
        response.setHeader('content-type', 'text/javascript');
        response.end(probe);
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;

    profile = await mkdtemp(join(tmpdir(), 'nunchi-prerender-'));
    const dist = join(packageRoot, 'dist', 'chrome');
    browser = spawn(
      chromium.executablePath(),
      [
        '--headless=new',
        // As Playwright starts it.
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-features=DisableLoadExtensionCommandLineSwitch',
        `--proxy-server=${DEAD_PROXY.server}`,
        // `localhost` may resolve to ::1 first, where the server does not listen.
        '--host-resolver-rules=MAP localhost 127.0.0.1',
        ...CHROMIUM_ARGS,
        `--user-data-dir=${profile}`,
        '--remote-debugging-port=0',
        `--disable-extensions-except=${dist}`,
        `--load-extension=${dist}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    const debuggerPort = await until('the browser', async () =>
      Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]),
    );
    worker = await until('the service worker', async () => {
      const response = await fetch(`http://127.0.0.1:${debuggerPort}/json/list`);
      const targets = (await response.json()) as {
        type: string;
        url: string;
        webSocketDebuggerUrl: string;
      }[];
      for (const target of targets) {
        if (target.type !== 'service_worker') continue;
        // The browser has extensions of its own.
        const found = await attach(target.webSocketDebuggerUrl);
        const manifest = 'JSON.stringify(chrome.runtime.getManifest().content_scripts ?? [])';
        if ((await found.evaluate<string>(manifest).catch(() => '')).includes('relay.js')) {
          return found;
        }
        found.close();
      }
      return undefined;
    });
  });

  afterAll(async () => {
    worker?.close();
    if (browser && browser.exitCode === null) {
      const gone = new Promise((resolve) => browser.once('exit', resolve));
      browser.kill();
      await gone;
    }
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server?.closeAllConnections();
    if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 10 });
  });

  it('puts the cross-site frames of an activated page on that page', async () => {
    const { evaluate } = worker;
    const site = `http://localhost:${port}`;
    await evaluate(`globalThis.seen = []; chrome.runtime.onMessage.addListener((message, sender) => {
      globalThis.seen.push({ type: message.type, url: message.url, frameId: sender.frameId });
      return false;
    })`);
    const tabId = await evaluate<number>(
      `chrome.tabs.create({ url: ${JSON.stringify(`${site}/a.html`)} }).then((tab) => tab.id)`,
    );
    const page = (key: string) =>
      evaluate<Stored | Stored[] | undefined>(
        `chrome.storage.session.get('${key}:${tabId}').then((items) => items['${key}:${tabId}'])`,
      );
    const b = await until('the findings of the frame', async () => {
      const state = (await page('page')) as Stored | undefined;
      return state?.url === `${site}/b.html` && (state?.events.length ?? 0) > 2 ? state : undefined;
    });
    // What makes this the case it is: the page was prerendered, and its frame announced itself
    // first.
    await expect
      .poll(() => evaluate(`chrome.tabs.get(${tabId}).then((tab) => tab.title)`), {
        timeout: 10_000,
      })
      .toBe('was prerendered');
    const starts = (await evaluate<Seen[]>('globalThis.seen')).filter(
      (message) => message.type === 'nunchi:doc-start',
    );
    const paths = starts.map(({ url = '' }) =>
      url.startsWith('http') ? new URL(url).pathname : url,
    );
    expect(paths[0]).toBe('/a.html');
    const top = paths.indexOf('/b.html');
    for (const frame of ['/frame.html', 'about:blank']) {
      expect(paths.indexOf(frame), frame).toBeGreaterThan(0);
      expect(paths.indexOf(frame), frame).toBeLessThan(top);
    }
    expect(paths.findIndex((path) => path.startsWith('blob:'))).toBeGreaterThan(0);

    expect(b.findings.map((f) => f.id)).toContain('canvas.readback');
    expect(b.frames).toHaveLength(3);
    expect(new Set(b.events.map((event) => event.doc)).size).toBe(3);
    expect(b.dropped).toBe(0);
    const badge = await evaluate(`chrome.action.getBadgeText({ tabId: ${tabId} })`);
    expect(badge).toBe('1');
    const previous = (await page('previous')) as Stored[];
    expect(previous.map((p) => [p.url, p.findings.length, p.frames.length])).toEqual([
      [`${site}/a.html`, 0, 0],
    ]);
  });
});
