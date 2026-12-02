/**
 * Background (service worker in Chromium, event page in Firefox): keeps the page state of each
 * tab, runs the detectors on every batch, updates the toolbar badge and shows notifications.
 *
 * A tab's page is its top-level document plus the frame documents that started under it. A new
 * top-level document starts a new page; the previous pages are kept for a while in memory so a
 * return from the back/forward cache shows what was observed there before.
 *
 * Nothing here talks to the network. The current page of each tab lives in `storage.session`
 * (memory only, cleared when the browser closes) so it survives service-worker restarts; settings
 * live in `storage.local`.
 */

import { classifyHost, classifyUrl, isLocalTarget } from '../core/address.ts';
import { validateBatch } from '../core/batch.ts';
import type { PageEvent } from '../core/events.ts';
import { hostOf } from '../core/url.ts';
import { ext } from './api.ts';
import { describeFinding } from './describe.ts';
import { t } from './i18n.ts';
import type { ExtensionMessage, PageView, RelayMessage } from './messages.ts';
import {
  addBatch,
  addEvents,
  adoptDocument,
  badgeFor,
  type PageState,
  pendingNotifications,
  registerFrame,
  restorePage,
  showDocument,
  startDocument,
  type TabPages,
  toView,
  WEB_REQUEST_DOC,
} from './page-store.ts';
import { DEFAULT_SETTINGS, normalizeSettings, SETTINGS_KEY, type Settings } from './settings.ts';

const PERSIST_DELAY_MS = 500;
const NOTIFY_INTERVAL_MS = 4000;
/**
 * Requests watched with webRequest, to catch loads the observer cannot see (elements from markup,
 * `setAttribute` or `innerHTML`, workers). The URL is classified like the observer's.
 */
const REQUEST_PATTERNS = ['http://*/*', 'https://*/*'];
/** URLs are compared the way the observer stores them. */
const MAX_URL_LENGTH = 2048;
/**
 * Requests from a document that has not announced itself yet wait this long for it: the preload
 * scanner fetches resources in the markup before the document's content scripts run.
 */
const PENDING_REQUEST_MS = 10_000;
const MAX_PENDING_REQUESTS = 100;

/** A local request seen by webRequest, kept until its document belongs to a page. */
interface LocalRequest {
  documentId: string | undefined;
  url: string;
  method: string;
  target: string;
  type: string;
  frameId: number;
  documentUrl: string | undefined;
  timeStamp: number;
}

const tabs = new Map<number, TabPages>();
const queues = new Map<number, Promise<unknown>>();
const persistTimers = new Map<number, ReturnType<typeof setTimeout>>();
const lastBadge = new Map<number, string>();
const lastNotified = new Map<number, number>();
const pendingRequests = new Map<number, LocalRequest[]>();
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

function tabOf(tabId: number): TabPages {
  let tab = tabs.get(tabId);
  if (!tab) {
    tab = { current: undefined, previous: [] };
    tabs.set(tabId, tab);
  }
  return tab;
}

async function load(tabId: number): Promise<PageState | undefined> {
  const tab = tabOf(tabId);
  if (tab.current) return tab.current;
  const stored = await ext.storage.session.get(storageKey(tabId));
  const state = restorePage(stored[storageKey(tabId)]);
  if (state && !tab.current) tab.current = state;
  return tab.current;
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

/** The tab shows another page: its badge is set again (the browser resets it on navigation). */
async function switched(state: PageState): Promise<void> {
  lastBadge.delete(state.tabId);
  await update(state);
}

/** A document started (or, from the back/forward cache, was shown again) in a tab. */
async function onDocument(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  message: RelayMessage,
) {
  if (message.type === 'nunchi:batch' || typeof message.url !== 'string') return;
  const relayDocId = String(message.relayDocId);
  await serialize(tabId, async () => {
    const tab = tabOf(tabId);
    if (frameId !== 0) {
      // A frame document belongs to the page that is shown when it starts.
      const state = await load(tabId);
      if (state) {
        registerFrame(state, relayDocId, documentId);
        await attachPending(state, documentId);
        persist(state);
      }
      return;
    }
    if (!tab.current) await load(tabId);
    const now = Date.now();
    const state =
      message.type === 'nunchi:doc-start'
        ? startDocument(tab, tabId, message.url, relayDocId, now)
        : showDocument(tab, tabId, message.url, relayDocId, now);
    if (documentId) adoptDocument(state, documentId);
    await attachPending(state, documentId);
    await switched(state);
  });
}

/** Adds a local request to a page, unless the page is local itself or already has it. */
function addLocalRequest(state: PageState, request: LocalRequest): boolean {
  const pageHost = hostOf(state.url);
  if (!pageHost || isLocalTarget(classifyHost(pageHost))) return false;
  // Already reported, by the observer or by an earlier request for the same URL.
  if (state.events.some((e) => e.kind === 'net.request' && e.data.url === request.url)) {
    return false;
  }
  const event: PageEvent = {
    seq: 0,
    t: Math.max(0, request.timeStamp - state.startedAt),
    kind: 'net.request',
    api: `webRequest.${request.type}`,
    data: { url: request.url, method: request.method, target: request.target },
    doc: {
      id: WEB_REQUEST_DOC,
      url: request.documentUrl ?? state.url,
      top: request.frameId === 0,
    },
  };
  addEvents(state, [event]);
  return true;
}

/** Requests that were waiting for this document to announce itself. */
async function attachPending(state: PageState, documentId: string | undefined): Promise<void> {
  const waiting = pendingRequests.get(state.tabId);
  if (!waiting || !documentId) return;
  const now = Date.now();
  const mine = waiting.filter((r) => r.documentId === documentId);
  pendingRequests.set(
    state.tabId,
    waiting.filter((r) => r.documentId !== documentId && now - r.timeStamp < PENDING_REQUEST_MS),
  );
  let added = false;
  for (const request of mine) added = addLocalRequest(state, request) || added;
  if (added) await update(state);
}

function hold(tabId: number, request: LocalRequest): void {
  const now = Date.now();
  const waiting = (pendingRequests.get(tabId) ?? []).filter(
    (r) => now - r.timeStamp < PENDING_REQUEST_MS,
  );
  if (waiting.length < MAX_PENDING_REQUESTS) waiting.push(request);
  pendingRequests.set(tabId, waiting);
}

async function onBatch(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  message: ExtensionMessage,
) {
  if (message.type !== 'nunchi:batch') return;
  const batch = validateBatch(message.batch);
  if (!batch) return;
  await serialize(tabId, async () => {
    let state = await load(tabId);
    if (!state) {
      // The page started before the background knew it (for example before a restart).
      if (frameId !== 0) return;
      state = startDocument(tabOf(tabId), tabId, batch.doc.url, message.relayDocId, Date.now());
      if (documentId) adoptDocument(state, documentId);
      await attachPending(state, documentId);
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

/**
 * Chromium tells where a message or request comes from in the document's life: a page that is
 * prerendering is not the one the user sees, and a document being unloaded belongs to the page
 * that is being left.
 */
function outsideShownPage(source: { documentLifecycle?: string }): boolean {
  return (
    source.documentLifecycle === 'prerender' || source.documentLifecycle === 'pending_deletion'
  );
}

ext.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  if (sender.id !== ext.runtime.id) return false;
  const message = raw as ExtensionMessage;
  const tabId = sender.tab?.id;
  const frameId = sender.frameId ?? 0;
  switch (message?.type) {
    case 'nunchi:doc-start':
    case 'nunchi:doc-show':
      if (tabId !== undefined && !outsideShownPage(sender)) {
        void onDocument(tabId, frameId, sender.documentId, message);
      }
      return false;
    case 'nunchi:batch':
      if (tabId !== undefined && !outsideShownPage(sender)) {
        void onBatch(tabId, frameId, sender.documentId, message);
      }
      return false;
    case 'nunchi:get-page':
      getPage(message.tabId).then(sendResponse, () => sendResponse(undefined));
      return true;
    default:
      return false;
  }
});

function onRequest(
  details: chrome.webRequest.OnBeforeRequestDetails & {
    documentLifecycle?: string;
    documentUrl?: string;
    documentId?: string;
    parentDocumentId?: string;
  },
): undefined {
  // A top-level navigation is the user (or a redirect) leaving the page, not a request it makes.
  if (details.tabId < 0 || details.type === 'main_frame' || outsideShownPage(details)) {
    return undefined;
  }
  const target = classifyUrl(details.url);
  if (!target || !isLocalTarget(target.target)) return undefined;
  const request: LocalRequest = {
    // The document that made the request; for a frame navigation, the frame's parent document.
    documentId: details.type === 'sub_frame' ? details.parentDocumentId : details.documentId,
    url: target.url.slice(0, MAX_URL_LENGTH),
    method: details.method,
    target: target.target,
    type: details.type,
    frameId: details.frameId,
    documentUrl: details.documentUrl ?? details.initiator,
    timeStamp: details.timeStamp,
  };
  const tabId = details.tabId;
  void serialize(tabId, async () => {
    const state = await load(tabId);
    const known = request.documentId;
    if (known && !state?.documentIds.includes(known)) {
      // A document of an earlier page, or one that has not announced itself yet.
      if (!tabOf(tabId).previous.some((page) => page.documentIds.includes(known))) {
        hold(tabId, request);
      }
      return;
    }
    // Without document ids (Firefox), the request belongs to the page shown.
    if (state && addLocalRequest(state, request)) await update(state);
  });
  return undefined;
}

try {
  ext.webRequest.onBeforeRequest.addListener(onRequest, { urls: REQUEST_PATTERNS });
} catch {
  // webRequest unavailable: the observer's own network hooks still cover script requests.
}

ext.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  pendingRequests.delete(tabId);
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
