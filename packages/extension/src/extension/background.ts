/**
 * Background (service worker in Chromium, event page in Firefox): keeps the page state of each
 * tab, runs the detectors on every batch, updates the toolbar badge and shows notifications.
 *
 * A tab's page is its top-level document plus the frame documents that started under it. A new
 * top-level document starts a new page; the previous pages are kept for a while so a return from
 * the back/forward cache shows what was observed there before.
 *
 * Which page a tab shows is learned from the relay's announcements (`nunchi:doc-start`,
 * `nunchi:doc-show`). A page can keep the second from being sent, so the background also asks the
 * tab's top-level document who it is when the tab's URL changes or the popup opens, and takes an
 * active top-level document that reports (Chromium tells the lifecycle) as the one shown.
 *
 * Nothing here talks to the network. The pages of each tab live in `storage.session` (memory
 * only, cleared when the browser closes) so they survive restarts of the background, which the
 * browser stops after about 30 s without events; settings live in `storage.local`.
 */

import { classifyHost, classifyUrl, isLocalTarget } from '../core/address.ts';
import { validateBatch } from '../core/batch.ts';
import type { PageEvent } from '../core/events.ts';
import { hostOf } from '../core/url.ts';
import { ext } from './api.ts';
import { describeFinding } from './describe.ts';
import { t } from './i18n.ts';
import type { ExtensionMessage, PageView, RelayMessage, WhoAnswer } from './messages.ts';
import {
  addBatch,
  addEvents,
  adoptDocument,
  badgeFor,
  countLost,
  type PageState,
  pendingNotifications,
  previousPageOf,
  previousPageOfFrame,
  previousToStore,
  registerFrame,
  restorePage,
  restorePrevious,
  showDocument,
  showsUnannouncedDocument,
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
/** Tabs whose stored pages were read since the background started. */
const loaded = new Set<number>();
/** Counts the times each tab showed another page, to tell when an answer has gone stale. */
const pageChanges = new Map<number, number>();
const queues = new Map<number, Promise<unknown>>();
const persistTimers = new Map<number, ReturnType<typeof setTimeout>>();
const lastBadge = new Map<number, string>();
const lastNotified = new Map<number, number>();
const pendingRequests = new Map<number, LocalRequest[]>();
let settings: Settings = DEFAULT_SETTINGS;

const storageKey = (tabId: number) => `page:${tabId}`;
const previousKey = (tabId: number) => `previous:${tabId}`;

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

/** The tab's current page, after reading its stored pages once per start of the background. */
async function load(tabId: number): Promise<PageState | undefined> {
  const tab = tabOf(tabId);
  if (loaded.has(tabId)) return tab.current;
  loaded.add(tabId);
  const stored = await ext.storage.session.get([storageKey(tabId), previousKey(tabId)]);
  if (!tab.current) tab.current = restorePage(stored[storageKey(tabId)]);
  if (tab.previous.length === 0) tab.previous = restorePrevious(stored[previousKey(tabId)]);
  return tab.current;
}

/**
 * Stores the tab's kept pages, which change only when the tab shows another page. When storage is
 * full, only the newest is kept; a copy that could not be replaced is removed, not left stale.
 */
async function storePrevious(tabId: number): Promise<void> {
  const tab = tabOf(tabId);
  const key = previousKey(tabId);
  for (const pages of [previousToStore(tab), tab.previous.slice(0, 1)]) {
    try {
      await ext.storage.session.set({ [key]: pages });
      return;
    } catch {
      // Over quota: try with less.
    }
  }
  await ext.storage.session.remove(key).catch(() => {});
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

/**
 * The tab shows a page: its badge is set again (the browser resets it on navigation), and when it
 * is another page than `before`, the kept pages are stored.
 */
async function switched(state: PageState, before: PageState | undefined): Promise<void> {
  const tabId = state.tabId;
  if (state !== before) {
    pageChanges.set(tabId, (pageChanges.get(tabId) ?? 0) + 1);
    await storePrevious(tabId);
  }
  lastBadge.delete(tabId);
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
    const before = await load(tabId);
    const now = Date.now();
    if (frameId !== 0) {
      let state = before;
      const kept =
        message.type === 'nunchi:doc-show' && !state?.frames.includes(relayDocId)
          ? previousPageOfFrame(tab, relayDocId)
          : undefined;
      if (kept) {
        // A frame of a kept page came back from the back/forward cache, so that page did too,
        // even though its top-level document did not say so.
        state = showDocument(tab, tabId, kept.url, kept.topDoc, now);
        await switched(state, before);
      }
      // A frame document belongs to the page that is shown when it starts.
      if (state) {
        registerFrame(state, relayDocId, documentId);
        await attachPending(state, documentId);
        persist(state);
      }
      return;
    }
    const state =
      message.type === 'nunchi:doc-start'
        ? startDocument(tab, tabId, message.url, relayDocId, now)
        : showDocument(tab, tabId, message.url, relayDocId, now);
    if (documentId) adoptDocument(state, documentId, true);
    await attachPending(state, documentId);
    await switched(state, before);
  });
}

/**
 * Asks the tab's top-level document who it is and shows its page if the tab's state is about
 * another one. The answer does not depend on DOM events, which a page can erase or stop.
 */
async function confirmShown(tabId: number): Promise<void> {
  const asked = pageChanges.get(tabId) ?? 0;
  let answer: WhoAnswer | undefined;
  try {
    answer = (await ext.tabs.sendMessage(tabId, { type: 'nunchi:who' }, { frameId: 0 })) as
      | WhoAnswer
      | undefined;
  } catch {
    // No relay there: not a web page, or its document has not started yet.
    return;
  }
  const relayDocId = answer?.relayDocId;
  const url = answer?.url;
  if (typeof relayDocId !== 'string' || relayDocId === '' || typeof url !== 'string') return;
  await serialize(tabId, async () => {
    const tab = tabOf(tabId);
    const before = await load(tabId);
    // The tab moved on while the question was out: the answer may be about the page it left.
    if ((pageChanges.get(tabId) ?? 0) !== asked || before?.topDoc === relayDocId) return;
    await switched(showDocument(tab, tabId, url, relayDocId, Date.now()), before);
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
  sender: { documentId?: string; documentLifecycle?: string; url?: string },
  message: ExtensionMessage,
) {
  if (message.type !== 'nunchi:batch') return;
  const batch = validateBatch(message.batch);
  if (!batch) return;
  const documentId = sender.documentId;
  const source = {
    relayDocId: String(message.relayDocId),
    top: frameId === 0,
    lifecycle: sender.documentLifecycle,
  };
  await serialize(tabId, async () => {
    const tab = tabOf(tabId);
    let state = await load(tabId);
    if (showsUnannouncedDocument(tab, source)) {
      // The tab shows a top-level document nobody announced: its announcement was lost, or the
      // page started before the background knew the tab.
      const before = state;
      const url = sender.url ?? batch.doc.url;
      state = showDocument(tab, tabId, url, source.relayDocId, Date.now());
      if (documentId) adoptDocument(state, documentId, true);
      await attachPending(state, documentId);
      await switched(state, before);
    }
    if (state && addBatch(state, batch, source)) {
      // A frame that reports stays among the page's recently used documents.
      if (documentId && !source.top) adoptDocument(state, documentId);
      await update(state);
      return;
    }
    // The last batch of a page being left, sent while it unloads, belongs to that page, which is
    // kept for a return.
    const kept = previousPageOf(tab, source);
    if (kept && addBatch(kept, batch, source)) {
      await storePrevious(tabId);
    } else if (state && !source.top && source.lifecycle === 'active') {
      // A frame of the page shown (Chromium says so) that the page does not know: lost, not
      // someone else's. Without a lifecycle (Firefox) it cannot be told from an earlier page's.
      countLost(state, batch);
      persist(state);
    }
  });
}

async function getPage(tabId: number): Promise<PageView | undefined> {
  // The popup must never show another page's findings.
  await confirmShown(tabId);
  return serialize(tabId, async () => {
    const state = await load(tabId);
    return state ? toView(state) : undefined;
  });
}

/**
 * Chromium tells where a message or request comes from in the document's life. A page that is
 * prerendering is not the one the user sees yet. Everything else goes to the page that knows the
 * document: a frame being unloaded (`pending_deletion`) can belong to the page shown, and a
 * top-level document being unloaded to the page being left.
 */
function prerendering(source: { documentLifecycle?: string }): boolean {
  return source.documentLifecycle === 'prerender';
}

/** Only a document that is shown announces a page; one in the back/forward cache is not. */
function announces(source: { documentLifecycle?: string }): boolean {
  return source.documentLifecycle === undefined || source.documentLifecycle === 'active';
}

ext.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  if (sender.id !== ext.runtime.id) return false;
  const message = raw as ExtensionMessage;
  const tabId = sender.tab?.id;
  const frameId = sender.frameId ?? 0;
  switch (message?.type) {
    case 'nunchi:doc-start':
    case 'nunchi:doc-show':
      if (tabId !== undefined && announces(sender)) {
        void onDocument(tabId, frameId, sender.documentId, message);
      }
      return false;
    case 'nunchi:batch':
      if (tabId !== undefined && !prerendering(sender)) {
        void onBatch(tabId, frameId, sender, message);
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
  if (details.tabId < 0 || details.type === 'main_frame' || prerendering(details)) {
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
      // A document of a kept page (one being left makes requests while it unloads), or one that
      // has not announced itself yet.
      const kept = tabOf(tabId).previous.find((page) => page.documentIds.includes(known));
      if (!kept) hold(tabId, request);
      else if (addLocalRequest(kept, request)) await storePrevious(tabId);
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

// A URL change is a new document, a return from the back/forward cache, or a same-document
// navigation; the first two normally announce themselves, and this covers the ones that cannot.
ext.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url !== undefined) void confirmShown(tabId);
});

ext.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  loaded.delete(tabId);
  pageChanges.delete(tabId);
  pendingRequests.delete(tabId);
  queues.delete(tabId);
  lastBadge.delete(tabId);
  lastNotified.delete(tabId);
  clearTimeout(persistTimers.get(tabId));
  persistTimers.delete(tabId);
  ext.storage.session.remove([storageKey(tabId), previousKey(tabId)]).catch(() => {});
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
