/**
 * The built extension (dist/firefox) installed into Firefox. Playwright cannot load Firefox
 * add-ons, so the test installs it as a temporary add-on through Firefox's remote debugging
 * protocol and reads what its background stored from there. Run `pnpm build` first.
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, firefox } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEAD_PROXY,
  FIREFOX_PREFS,
  packageRoot,
  pageUrl,
  routeFixtureSite,
  SITE,
  TRACKER,
} from './harness.ts';

const dist = join(packageRoot, 'dist', 'firefox');
const ADDON_ID = 'extension@nunchi-dev';

type Packet = Record<string, unknown> & { from?: string; type?: string };

/** A connection to Firefox's remote debugging server: length-prefixed JSON packets. */
class Debugger {
  private buffer = Buffer.alloc(0);
  private readonly queued: Packet[] = [];
  private readonly waiting: { match: (p: Packet) => boolean; resolve: (p: Packet) => void }[] = [];

  private readonly socket: Socket;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        const colon = this.buffer.indexOf(0x3a);
        if (colon < 0) return;
        const length = Number(this.buffer.subarray(0, colon).toString());
        if (this.buffer.length < colon + 1 + length) return;
        const packet = JSON.parse(
          this.buffer.subarray(colon + 1, colon + 1 + length).toString(),
        ) as Packet;
        this.buffer = this.buffer.subarray(colon + 1 + length);
        const at = this.waiting.findIndex((w) => w.match(packet));
        if (at >= 0) this.waiting.splice(at, 1)[0]?.resolve(packet);
        else this.queued.push(packet);
      }
    });
  }

  static async open(port: number): Promise<Debugger> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const socket = connect(port, '127.0.0.1');
      const opened = await new Promise<boolean>((resolve) => {
        socket.once('connect', () => resolve(true));
        socket.once('error', () => resolve(false));
      });
      if (opened) {
        const connection = new Debugger(socket);
        await connection.next(); // the server's greeting
        return connection;
      }
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('Firefox did not open its remote debugging server');
  }

  next(match: (p: Packet) => boolean = () => true, timeoutMs = 20_000): Promise<Packet> {
    const at = this.queued.findIndex(match);
    if (at >= 0) return Promise.resolve(this.queued.splice(at, 1)[0] as Packet);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer from Firefox')), timeoutMs);
      this.waiting.push({
        match,
        resolve: (p) => {
          clearTimeout(timer);
          resolve(p);
        },
      });
    });
  }

  /**
   * Sends a request and waits for its answer: the next packet from that actor without a `type`,
   * which is how answers differ from the notifications an actor also sends (`addonListChanged`).
   */
  async request(to: string, type: string, fields: Record<string, unknown> = {}): Promise<Packet> {
    this.socket.write(packetOf({ to, type, ...fields }));
    return this.next((p) => p.from === to && p.type === undefined);
  }

  send(packet: Record<string, unknown>): void {
    this.socket.write(packetOf(packet));
  }

  close(): void {
    this.socket.destroy();
  }
}

function packetOf(packet: Record<string, unknown>): string {
  const text = JSON.stringify(packet);
  return `${Buffer.byteLength(text)}:${text}`;
}

/**
 * A port nothing listens on now. Another process could take it before Firefox does; the browser
 * test files run one after another (vitest.e2e.config.ts), so none of them competes for it.
 */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no free port');
  return address.port;
}

/** Installs dist/firefox and returns a function that runs code in its background page. */
async function installAddon(port: number): Promise<(code: string) => Promise<unknown>> {
  const rdp = await Debugger.open(port);
  const root = await rdp.request('root', 'getRoot');
  const installed = await rdp.request(String(root.addonsActor), 'installTemporaryAddon', {
    addonPath: dist,
    openDevTools: false,
  });
  if (installed.error) throw new Error(`installing the add-on failed: ${String(installed.error)}`);
  const { addons } = (await rdp.request('root', 'listAddons')) as unknown as {
    addons: { id: string; actor: string }[];
  };
  const addon = addons.find((a) => a.id === ADDON_ID);
  if (!addon) throw new Error('the add-on is not listed');
  const watcher = await rdp.request(addon.actor, 'getWatcher', {
    isServerTargetSwitchingEnabled: true,
  });
  const watcherActor = String(watcher.actor ?? watcher.from);
  rdp.send({ to: watcherActor, type: 'watchTargets', targetType: 'frame' });
  const background = await rdp.next(
    (p) =>
      p.from === watcherActor &&
      p.type === 'target-available-form' &&
      /^moz-extension:\/\/.*background/.test(String((p.target as Packet | undefined)?.url)),
  );
  const consoleActor = String((background.target as Packet).consoleActor);
  return async (code) => {
    rdp.send({
      to: consoleActor,
      type: 'evaluateJSAsync',
      text: `(async () => JSON.stringify(await (async () => { ${code} })()))()`,
      mapped: { await: true },
    });
    const ack = await rdp.next(
      (p) => p.from === consoleActor && 'resultID' in p && p.type !== 'evaluationResult',
    );
    const answer = await rdp.next(
      (p) =>
        p.from === consoleActor && p.type === 'evaluationResult' && p.resultID === ack.resultID,
    );
    if (answer.exception) throw new Error(`evaluation failed: ${JSON.stringify(answer.exception)}`);
    let result = answer.result as unknown;
    if (typeof result === 'object' && result !== null && (result as Packet).type === 'longString') {
      const long = result as { actor: string; length: number };
      result = (await rdp.request(long.actor, 'substring', { start: 0, end: long.length }))
        .substring;
    }
    return typeof result === 'string' ? JSON.parse(result) : undefined;
  };
}

interface StoredState {
  findings: { id: string; scripts: { url: string; origin?: string; sandboxed?: true }[] }[];
}

describe('extension in Firefox', () => {
  let context: BrowserContext;
  let profile: string;
  let background: (code: string) => Promise<unknown>;

  beforeAll(async () => {
    await stat(join(dist, 'manifest.json')).catch(() => {
      throw new Error('dist/firefox is missing: run `pnpm build` in packages/extension first');
    });
    const port = await freePort();
    profile = await mkdtemp(join(tmpdir(), 'nunchi-ff-ext-'));
    context = await firefox.launchPersistentContext(profile, {
      headless: true,
      proxy: DEAD_PROXY,
      args: ['-start-debugger-server', String(port)],
      firefoxUserPrefs: {
        ...FIREFOX_PREFS,
        'devtools.debugger.remote-enabled': true,
        'devtools.debugger.prompt-connection': false,
        'devtools.chrome.enabled': true,
      },
    });
    await routeFixtureSite(context);
    background = await installAddon(port);
  });

  afterAll(async () => {
    await context?.close();
    if (profile) await rm(profile, { recursive: true, force: true });
  });

  async function stored(url: string): Promise<StoredState | undefined> {
    const tabId = (await background(
      `return (await browser.tabs.query({ url: ${JSON.stringify(url)} }))[0]?.id ?? -1`,
    )) as number;
    if (tabId < 0) throw new Error(`the extension sees no tab for ${url}`);
    let state: StoredState | undefined;
    for (let attempt = 0; attempt < 40; attempt++) {
      state = (await background(
        `const key = 'page:${tabId}'; return (await browser.storage.session.get(key))[key] ?? null`,
      )) as StoredState | undefined;
      if ((state?.findings ?? []).some((f) => f.id === 'canvas.readback')) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return state ?? undefined;
  }

  // Container check of December 2026: Firefox put no content script into frames with an opaque
  // origin until the manifest asked for `match_origin_as_fallback`.
  it('gives code in blank, srcdoc and opaque frames to the frame that made them', async () => {
    const cases = [
      { name: 'own-blank', url: 'about:blank', origin: SITE },
      { name: 'own-srcdoc', url: 'about:srcdoc', origin: SITE },
      { name: 'widget-blank', url: 'about:blank', origin: TRACKER },
      { name: 'widget-srcdoc', url: 'about:srcdoc', origin: TRACKER },
      { name: 'widget-nested-blank', url: 'about:blank', origin: TRACKER },
      { name: 'own-sandboxed-srcdoc', url: 'about:srcdoc', origin: SITE, sandboxed: true },
      { name: 'widget-sandboxed-srcdoc', url: 'about:srcdoc', origin: TRACKER, sandboxed: true },
      { name: 'own-opaque-blank', url: 'about:blank', origin: 'null' },
    ];
    for (const { name, url, origin, sandboxed } of cases) {
      const page = await context.newPage();
      await page.goto(pageUrl(name));
      const state = await stored(pageUrl(name));
      const scripts = state?.findings.find((f) => f.id === 'canvas.readback')?.scripts;
      expect(scripts, name).toEqual([expect.objectContaining({ url, origin })]);
      expect(scripts?.[0]?.sandboxed, name).toBe(sandboxed);
      await page.close();
    }
  });
});
