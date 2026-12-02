/**
 * Background (service worker in Chromium, event page in Firefox): keeps one page state per tab,
 * runs the detectors on every batch, updates the toolbar badge and shows notifications.
 *
 * Nothing here talks to the network. State lives in `storage.session` (memory only, cleared when
 * the browser closes) so it survives service-worker restarts; settings live in `storage.local`.
 */

import { classifyHost, classifyUrl, isLocalTarget } from '../core/address.ts';
import { validateBatch } from '../core/batch.ts';
import type { PageEvent } from '../core/events.ts';
import { hostOf } from '../core/url.ts';
import { ext } from './api.ts';
import { describeFinding } from './describe.ts';
import { t } from './i18n.ts';
import type { ExtensionMessage, PageView } from './messages.ts';
import {
  addBatch,
  addEvents,
  badgeFor,
  newPage,
  type PageState,
  pendingNotifications,
  restorePage,
  toView,
} from './page-store.ts';
import { DEFAULT_SETTINGS, normalizeSettings, SETTINGS_KEY, type Settings } from './settings.ts';

const PERSIST_DELAY_MS = 500;
const NOTIFY_INTERVAL_MS = 4000;
/** Local hosts watched with webRequest, to catch element loads the observer cannot see. */
const LOCAL_URL_PATTERNS = [
  '*://localhost/*',
  '*://*.localhost/*',
  '*://127.0.0.1/*',
  '*://0.0.0.0/*',
  '*://*.local/*',
];

const pages = new Map<number, PageState>();
const queues = new Map<number, Promise<unknown>>();
const persistTimers = new Map<number, ReturnType<typeof setTimeout>>();
const lastBadge = new Map<number, string>();
const lastNotified = new Map<number, number>();
let settings: Settings = DEFAULT_SETTINGS;

const storageKey = (tabId: number) => `page:${tabId}`;

/** Runs `task` after every earlier task for the same tab. */
function serialize<T>(tabId: number, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(tabId) ?? Promise.resolve();
  const next = previous.then(task, task);
  queues.set(
    tabId,
    next.catch(() => undefined),
  );
  return next;
}

async function load(tabId: number): Promise<PageState | undefined> {
  const cached = pages.get(tabId);
  if (cached) return cached;
  const stored = await ext.storage.session.get(storageKey(tabId));
  const state = restorePage(stored[storageKey(tabId)]);
  if (state) pages.set(tabId, state);
  return state;
}

function persist(state: PageState): void {
  const tabId = state.tabId;
  clearTimeout(persistTimers.get(tabId));
  persistTimers.set(
    tabId,
    setTimeout(() => {
      persistTimers.delete(tabId);
      ext.storage.session.set({ [storageKey(tabId)]: state }).catch(() => {});
    }, PERSIST_DELAY_MS),
  );
}

async function update(state: PageState): Promise<void> {
  persist(state);
  await updateBadge(state);
  await notify(state);
}

async function updateBadge(state: PageState): Promise<void> {
  const badge = badgeFor(state);
  const key = `${badge.text}|${badge.color}`;
  if (lastBadge.get(state.tabId) === key) return;
  lastBadge.set(state.tabId, key);
  const tabId = state.tabId;
  try {
    await ext.action.setBadgeText({ tabId, text: badge.text });
    await ext.action.setBadgeBackgroundColor({ tabId, color: badge.color });
    await ext.action.setBadgeTextColor?.({ tabId, color: '#FFFFFF' });
    await ext.action.setTitle({
      tabId,
      title: badge.count > 0 ? t('action_title_count', [badge.count]) : t('action_title_none'),
    });
  } catch {
    // The tab closed in the meantime.
  }
}

async function notify(state: PageState): Promise<void> {
  const pending = pendingNotifications(state, settings.notifications);
  if (pending.length === 0) return;
  const now = Date.now();
  if (now - (lastNotified.get(state.tabId) ?? 0) < NOTIFY_INTERVAL_MS) return;
  lastNotified.set(state.tabId, now);
  state.notified.push(...pending.map((f) => f.id));
  persist(state);
  const titles = pending.map((f) => describeFinding(f, t).title).join(', ');
  try {
    await ext.notifications.create(`nunchi:${state.tabId}:${now}`, {
      type: 'basic',
      iconUrl: ext.runtime.getURL('icons/icon-128.png'),
      title: t('notify_title'),
      message: t('notify_message', [hostOf(state.url) ?? state.url, titles]),
    });
  } catch {
    // Notifications can be disabled at the OS level.
  }
}

async function onDocStart(tabId: number, frameId: number, url: string, relayDocId: string) {
  if (frameId !== 0) return;
  await serialize(tabId, async () => {
    const state = newPage(tabId, url, relayDocId, Date.now());
    pages.set(tabId, state);
    lastBadge.delete(tabId);
    await update(state);
  });
}

async function onBatch(tabId: number, frameId: number, message: ExtensionMessage) {
  if (message.type !== 'nunchi:batch') return;
  const batch = validateBatch(message.batch);
  if (!batch) return;
  await serialize(tabId, async () => {
    let state = await load(tabId);
    if (!state) {
      if (frameId !== 0) return;
      state = newPage(tabId, batch.doc.url, message.relayDocId, Date.now());
      pages.set(tabId, state);
    }
    if (addBatch(state, batch, { relayDocId: message.relayDocId, top: frameId === 0 })) {
      await update(state);
    }
  });
}

async function getPage(tabId: number): Promise<PageView | undefined> {
  return serialize(tabId, async () => {
    const state = await load(tabId);
    return state ? toView(state) : undefined;
  });
}

ext.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  if (sender.id !== ext.runtime.id) return false;
  const message = raw as ExtensionMessage;
  const tabId = sender.tab?.id;
  const frameId = sender.frameId ?? 0;
  switch (message?.type) {
    case 'nunchi:doc-start':
      if (tabId !== undefined && typeof message.url === 'string') {
        void onDocStart(tabId, frameId, message.url, String(message.relayDocId));
      }
      return false;
    case 'nunchi:batch':
      if (tabId !== undefined) void onBatch(tabId, frameId, message);
      return false;
    case 'nunchi:get-page':
      getPage(message.tabId).then(sendResponse, () => sendResponse(undefined));
      return true;
    default:
      return false;
  }
});

function onLocalRequest(details: chrome.webRequest.OnBeforeRequestDetails): undefined {
  if (details.tabId < 0) return undefined;
  const target = classifyUrl(details.url);
  if (!target || !isLocalTarget(target.target)) return undefined;
  void serialize(details.tabId, async () => {
    const state = await load(details.tabId);
    const pageHost = state ? hostOf(state.url) : undefined;
    if (!state || !pageHost || isLocalTarget(classifyHost(pageHost))) return;
    const seen = state.events.some((e) => e.kind === 'net.request' && e.data.url === target.url);
    if (seen) return;
    const documentUrl =
      (details as { documentUrl?: string }).documentUrl ?? details.initiator ?? state.url;
    const event: PageEvent = {
      seq: 0,
      t: Math.max(0, details.timeStamp - state.startedAt),
      kind: 'net.request',
      api: `webRequest.${details.type}`,
      data: { url: target.url, method: details.method, target: target.target },
      doc: { id: 'webRequest', url: documentUrl, top: details.frameId === 0 },
    };
    addEvents(state, [event]);
    await update(state);
  });
  return undefined;
}

try {
  ext.webRequest.onBeforeRequest.addListener(onLocalRequest, { urls: LOCAL_URL_PATTERNS });
} catch {
  // webRequest unavailable: the observer's own network hooks still cover script requests.
}

ext.tabs.onRemoved.addListener((tabId) => {
  pages.delete(tabId);
  queues.delete(tabId);
  lastBadge.delete(tabId);
  lastNotified.delete(tabId);
  clearTimeout(persistTimers.get(tabId));
  persistTimers.delete(tabId);
  ext.storage.session.remove(storageKey(tabId)).catch(() => {});
});

ext.notifications.onClicked.addListener((notificationId) => {
  const tabId = Number(notificationId.split(':')[1]);
  if (!Number.isInteger(tabId)) return;
  ext.tabs
    .update(tabId, { active: true })
    .then((tab) =>
      tab?.windowId === undefined ? undefined : ext.windows.update(tab.windowId, { focused: true }),
    )
    .catch(() => {});
  ext.notifications.clear(notificationId).catch(() => {});
});

async function loadSettings(): Promise<void> {
  const stored = await ext.storage.local.get(SETTINGS_KEY);
  settings = normalizeSettings(stored[SETTINGS_KEY]);
}

ext.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[SETTINGS_KEY]) {
    settings = normalizeSettings(changes[SETTINGS_KEY].newValue);
  }
});

void loadSettings();
