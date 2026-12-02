/**
 * The built extension (dist/chrome) loaded into Chromium: badge, notification, popup in English
 * and Korean, and no network use of its own. Run `pnpm build` first.
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, chromium, type Worker } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHROMIUM_ARGS, DEAD_PROXY, packageRoot, pageUrl, routeFixtureSite } from './harness.ts';

const dist = join(packageRoot, 'dist', 'chrome');

interface Loaded {
  context: BrowserContext;
  worker: Worker;
  id: string;
  profile: string;
  requests: string[];
}

async function launch(lang: string): Promise<Loaded> {
  await stat(join(dist, 'manifest.json')).catch(() => {
    throw new Error('dist/chrome is missing: run `pnpm build` in packages/extension first');
  });
  const profile = await mkdtemp(join(tmpdir(), 'nunchi-ext-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    proxy: DEAD_PROXY,
    args: [
      ...CHROMIUM_ARGS,
      `--lang=${lang}`,
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
    ],
  });
  const requests: string[] = [];
  context.on('request', (request) => requests.push(request.url()));
  await routeFixtureSite(context);
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const id = new URL(worker.url()).host;
  return { context, worker, id, profile, requests };
}

async function close(loaded: Loaded | undefined): Promise<void> {
  if (!loaded) return;
  await loaded.context.close();
  await rm(loaded.profile, { recursive: true, force: true });
}

async function tabIdOf(worker: Worker, url: string): Promise<number> {
  return worker.evaluate(async (target) => {
    const tabs = await chrome.tabs.query({ url: target });
    return tabs[0]?.id ?? -1;
  }, url);
}

/** The page state the background stored for a tab, once it has the expected shape. */
async function storedState(
  worker: Worker,
  tabId: number,
  ready: (state: StoredState | undefined) => boolean,
): Promise<StoredState | undefined> {
  let state: StoredState | undefined;
  for (let attempt = 0; attempt < 40; attempt++) {
    state = (await worker.evaluate(async (id) => {
      const key = `page:${id}`;
      return (await chrome.storage.session.get(key))[key];
    }, tabId)) as StoredState | undefined;
    if (ready(state)) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return state;
}

/**
 * The silent graph is first reported as an analysed oscillator and confirmed as a hidden context
 * by the observer's snapshot one second after it was connected.
 */
async function waitForHiddenAudio(worker: Worker, tabId: number): Promise<void> {
  const state = await storedState(worker, tabId, (s) =>
    (s?.findings ?? []).some((f) => f.id === 'audio.hidden-context'),
  );
  expect(state?.findings.map((f) => f.id)).toContain('audio.hidden-context');
  // The notification is created right after the state is stored.
  await new Promise((resolve) => setTimeout(resolve, 300));
}

interface StoredState {
  url: string;
  findings: { id: string; facts: Record<string, unknown> }[];
  events: { api: string; data: Record<string, unknown> }[];
}

async function waitForBadge(worker: Worker, tabId: number, expected: string): Promise<string> {
  let text = '';
  for (let attempt = 0; attempt < 40; attempt++) {
    text = await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    if (text === expected) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return text;
}

describe('extension in Chromium (English)', () => {
  let loaded: Loaded;
  beforeAll(async () => {
    loaded = await launch('en-US');
  });
  afterAll(async () => {
    await close(loaded);
  });

  it('flags the silent audio graph with the badge, a notification and the popup', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('silent-audio'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('silent-audio'));
    expect(tabId).toBeGreaterThan(0);
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await waitForHiddenAudio(loaded.worker, tabId);

    const title = await loaded.worker.evaluate(
      (id) => chrome.action.getTitle({ tabId: id }),
      tabId,
    );
    expect(title).toBe('Nunchi: 1 fingerprinting techniques on this page');
    const notifications = await loaded.worker.evaluate(() => chrome.notifications.getAll());
    expect(Object.keys(notifications).some((key) => key.startsWith(`nunchi:${tabId}:`))).toBe(true);

    const popup = await loaded.context.newPage();
    await popup.goto(`chrome-extension://${loaded.id}/popup.html?tabId=${tabId}`);
    await popup.getByText('Hidden audio context').waitFor();
    const text = (await popup.locator('body').textContent()) ?? '';
    expect(text).toContain('shop.example');
    expect(text).toContain('Nunchi only observes');
    expect(text).toContain(
      'OscillatorNode(sawtooth, 440 Hz) → AnalyserNode(fftSize 2048) → ScriptProcessorNode(bufferSize 4096) → GainNode(gain 0) → AudioDestinationNode',
    );
    expect(text).toContain('https://shop.example/silent-audio.js');
    await popup.close();
    await page.close();
  });

  it('counts every technique on the fingerprinting page', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('fingerprint'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('fingerprint'));
    // audio (offline), canvas, webgl, fonts, webrtc, server-side
    expect(await waitForBadge(loaded.worker, tabId, '6')).toBe('6');
    await page.close();
  });

  it('shows nothing for everyday API use', async () => {
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('benign'));
    await page.waitForTimeout(1500);
    const tabId = await tabIdOf(loaded.worker, pageUrl('benign'));
    const text = await loaded.worker.evaluate(
      (id) => chrome.action.getBadgeText({ tabId: id }),
      tabId,
    );
    expect(text).toBe('');
    await page.close();
  });

  it('makes no network requests of its own', () => {
    const own = loaded.requests.filter(
      (url) => !url.startsWith('https://shop.example/') && !url.startsWith('chrome-extension://'),
    );
    // Only page traffic to the fixture site, its tracker script and its test endpoints.
    expect(
      own.every((url) =>
        /^(https:\/\/(cdn|collect)\.tracker\.example|http:\/\/127\.0\.0\.1:47613|http:\/\/192\.168\.0\.1)/.test(
          url,
        ),
      ),
    ).toBe(true);
  });
});

describe('extension in Chromium (Korean)', () => {
  let loaded: Loaded | undefined;
  beforeAll(async () => {
    loaded = await launch('ko');
  });
  afterAll(async () => {
    await close(loaded);
  });

  it('shows the popup and options in Korean', async () => {
    if (!loaded) throw new Error('not launched');
    const page = await loaded.context.newPage();
    await page.goto(pageUrl('silent-audio'));
    const tabId = await tabIdOf(loaded.worker, pageUrl('silent-audio'));
    expect(await waitForBadge(loaded.worker, tabId, '1')).toBe('1');
    await waitForHiddenAudio(loaded.worker, tabId);
    const popup = await loaded.context.newPage();
    await popup.goto(`chrome-extension://${loaded.id}/popup.html?tabId=${tabId}`);
    await popup.getByText('숨은 오디오 컨텍스트').waitFor();
    expect(await popup.locator('body').textContent()).toContain('Nunchi는 관찰만 합니다');

    const options = await loaded.context.newPage();
    await options.goto(`chrome-extension://${loaded.id}/options.html`);
    await options.getByText('시스템 알림').waitFor();
    expect(await options.locator('#contribute').isDisabled()).toBe(true);
    await options.locator('input[value="off"]').check();
    await options.getByText('저장했습니다.').waitFor();
    const stored = await loaded.worker.evaluate(() => chrome.storage.local.get('settings'));
    expect(stored.settings).toEqual({ notifications: 'off', contribute: false });
  });
});
