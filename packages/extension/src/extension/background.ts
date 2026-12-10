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
 * active top-level document that reports (Chromium tells the lifecycle) as the one shown. A frame
 * goes to the page of the top-level document that contains it, which Chromium tells.
 *
 * Nothing here talks to the network. The pages of each tab, and the requests waiting for their
 * document, live in `storage.session` (memory only, cleared when the browser closes) so they
 * survive restarts of the background, which the browser stops after about 30 s without events.
 * Kept pages have a budget across tabs there, so the pages the tabs show always fit; settings live
 * in `storage.local`.
 */

import { classifyHost, classifyUrl, isLocalTarget } from '../core/address.ts';
import { validateBatch } from '../core/batch.ts';
import type { PageEvent } from '../core/events.ts';
import { hostOf } from '../core/url.ts';
import { ext } from './api.ts';
import { describeFinding } from './describe.ts';
import { t } from './i18n.ts';
import type {
  ExtensionMessage,
  PageView,
  RelayMessage,
  WhoAnswer,
  WhoMessage,
} from './messages.ts';
import {
  addBatch,
  addEvents,
  adoptDocument,
  badgeFor,
  batchSource,
  budgetStoredPrevious,
  countLost,
  type PageState,
  pendingNotifications,
  previousPageOf,
  previousPageOfFrame,
  previousToStore,
  registerFrame,
  restorePage,
  restorePrevious,
  restoreStoredPrevious,
  type StoredPrevious,
  showDocument,
  showsUnannouncedDocument,
  startDocument,
  type TabPages,
  toStored,
  toView,
  WEB_REQUEST_DOC,
} from './page-store.ts';
import { holdRequest, type LocalRequest, restoreRequests, takeRequests } from './pending.ts';
import { DEFAULT_SETTINGS, normalizeSettings, SETTINGS_KEY, type Settings } from './settings.ts';

const PERSIST_DELAY_MS = 500;
const NOTIFY_INTERVAL_MS = 4000;
/**
 * How long the popup waits for the tab's top-level document to say who it is. A page whose main
 * thread is busy (a long script, a dialog) cannot answer.
 */
const WHO_TIMEOUT_MS = 300;
/**
 * How long the batches of a frame wait for the top-level document that contains it to announce
 * itself: when a prerendered page is activated, its cross-site frames load at once while its own
 * main thread may be busy. After this, what the frame observes until then is counted as lost. Less
 * than the 30 s after which the browser stops a background without events.
 */
const ANNOUNCE_TIMEOUT_MS = 20_000;
/** Frames nested deeper than this are not looked up. */
const MAX_FRAME_DEPTH = 20;
/**
 * Requests watched with webRequest, to catch loads the observer cannot see (elements from markup,
 * `setAttribute` or `innerHTML`, workers). The URL is classified like the observer's.
 */
const REQUEST_PATTERNS = ['http://*/*', 'https://*/*'];
/** URLs are compared the way the observer stores them. */
const MAX_URL_LENGTH = 2048;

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
/** Frame documents whose page is being looked up, by relay id. */
const placing = new Map<string, Promise<void>>();
/** Resolved when the tab next learns which page it shows. */
const nextShown = new Map<number, { promise: Promise<void>; resolve(): void }>();
/** Pages that could not be stored even without any kept pages, and the size they had then. */
const unstorable = new WeakMap<PageState, number>();
let settings: Settings = DEFAULT_SETTINGS;

const storageKey = (tabId: number) => `page:${tabId}`;
const previousKey = (tabId: number) => `previous:${tabId}`;
const pendingKey = (tabId: number) => `pending:${tabId}`;
/** What each tab's stored kept pages take, for the budget across tabs. */
const PREVIOUS_INDEX_KEY = 'previous-index';
let storedPrevious: Map<number, StoredPrevious> | undefined;
let storageQueue: Promise<unknown> = Promise.resolve();

/** Runs `task` after every earlier one that changes what kept pages take in storage. */
function withStorage<T>(task: () => Promise<T>): Promise<T> {
  const next = storageQueue.then(task, task);
  storageQueue = next.catch(() => undefined);
  return next;
}

async function previousIndex(): Promise<Map<number, StoredPrevious>> {
  if (!storedPrevious) {
    const stored = await ext.storage.session.get(PREVIOUS_INDEX_KEY);
    storedPrevious = new Map(
      restoreStoredPrevious(stored[PREVIOUS_INDEX_KEY]).map((entry) => [entry.tabId, entry]),
    );
  }
  return storedPrevious;
}

async function saveIndex(index: Map<number, StoredPrevious>): Promise<void> {
  await ext.storage.session.set({ [PREVIOUS_INDEX_KEY]: [...index.values()] }).catch(() => {});
}

/** Removes a tab's stored kept pages; they stay in memory. */
async function forgetStoredPrevious(index: Map<number, StoredPrevious>, tabId: number) {
  index.delete(tabId);
  await ext.storage.session.remove(previousKey(tabId)).catch(() => {});
}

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
  const stored = await ext.storage.session.get([
    storageKey(tabId),
    previousKey(tabId),
    pendingKey(tabId),
  ]);
  if (!tab.current) tab.current = restorePage(stored[storageKey(tabId)]);
  if (tab.previous.length === 0) tab.previous = restorePrevious(stored[previousKey(tabId)]);
  const restored = restoreRequests(stored[pendingKey(tabId)], Date.now());
  if (restored.length > 0) {
    pendingRequests.set(tabId, [...restored, ...(pendingRequests.get(tabId) ?? [])]);
  }
  return tab.current;
}

/**
 * Stores the tab's kept pages, which change only when the tab shows another page, within the
 * budget of all tabs: other tabs' kept pages give way, least recently stored first. A copy that
 * could not be replaced is removed, not left stale.
 */
async function storePrevious(tabId: number): Promise<void> {
  const pages = previousToStore(tabOf(tabId));
  const sizes = pages.map((page) => JSON.stringify(page).length);
  await withStorage(async () => {
    const index = await previousIndex();
    const others = [...index.values()].filter((entry) => entry.tabId !== tabId);
    const { evict, keep } = budgetStoredPrevious(others, sizes);
    for (const other of evict) await forgetStoredPrevious(index, other);
    try {
      if (keep === 0) throw new Error('nothing fits');
      await ext.storage.session.set({ [previousKey(tabId)]: pages.slice(0, keep) });
      let chars = 0;
      for (let i = 0; i < keep; i++) chars += sizes[i] ?? 0;
      index.set(tabId, { tabId, chars, at: Date.now() });
    } catch {
      await forgetStoredPrevious(index, tabId);
    }
    await saveIndex(index);
  });
}

function persist(state: PageState): void {
  const tabId = state.tabId;
  clearTimeout(persistTimers.get(tabId));
  persistTimers.set(
    tabId,
    setTimeout(() => {
      persistTimers.delete(tabId);
      void storeCurrent(tabId, state);
    }, PERSIST_DELAY_MS),
  );
}

/**
 * Stores the page a tab shows. When storage is full, kept pages give way, least recently stored
 * first, until it fits (review finding extension-docs-r3-4). When even all of them do not make
 * room, they are put back, and the page leaves them alone while it is as large as it was then
 * (review finding extension-docs-r4-2).
 */
async function storeCurrent(tabId: number, state: PageState): Promise<void> {
  const page = toStored(state);
  const write = () => ext.storage.session.set({ [storageKey(tabId)]: page });
  try {
    await write();
    return;
  } catch {
    // Over quota.
  }
  const chars = JSON.stringify(page).length;
  const failed = unstorable.get(state);
  if (failed !== undefined && chars >= failed) return;
  await withStorage(async () => {
    const index = await previousIndex();
    const entries = [...index.values()].sort((a, b) => a.at - b.at);
    const kept = await ext.storage.session.get(entries.map((entry) => previousKey(entry.tabId)));
    let stored = false;
    for (const entry of entries) {
      await forgetStoredPrevious(index, entry.tabId);
      try {
        await write();
        stored = true;
        break;
      } catch {
        // Still over quota.
      }
    }
    if (!stored) {
      unstorable.set(state, chars);
      for (const entry of entries.reverse()) {
        const key = previousKey(entry.tabId);
        if (kept[key] === undefined) continue;
        try {
          await ext.storage.session.set({ [key]: kept[key] });
          index.set(entry.tabId, entry);
        } catch {
          // Lost when the background restarts.
        }
      }
    }
    await saveIndex(index);
  });
}

/** Stores the requests waiting in a tab, or removes the copy when none wait. */
async function storePending(tabId: number): Promise<void> {
  const waiting = pendingRequests.get(tabId) ?? [];
  const key = pendingKey(tabId);
  await (waiting.length > 0
    ? ext.storage.session.set({ [key]: waiting })
    : ext.storage.session.remove(key)
  ).catch(() => {});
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
  nextShown.get(tabId)?.resolve();
  nextShown.delete(tabId);
  lastBadge.delete(tabId);
  await update(state);
}

/** Resolves when the tab next learns which page it shows. */
function pageShown(tabId: number): Promise<void> {
  let next = nextShown.get(tabId);
  if (!next) {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    next = { promise, resolve };
    nextShown.set(tabId, next);
  }
  return next.promise;
}

/** A document started (or, from the back/forward cache, was shown again) in a tab. */
async function onDocument(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  message: RelayMessage,
  tabUrl: string | undefined,
) {
  if (message.type === 'nunchi:batch' || typeof message.url !== 'string') return;
  const { type, url } = message;
  const relayDocId = String(message.relayDocId);
  if (frameId !== 0) {
    // Its batches wait until it is placed.
    const frame: AnnouncedFrame = { tabId, frameId, documentId, relayDocId, tabUrl };
    const placed = placeFrame(frame, type === 'nunchi:doc-show');
    placing.set(relayDocId, placed);
    try {
      await placed;
    } finally {
      if (placing.get(relayDocId) === placed) placing.delete(relayDocId);
    }
    return;
  }
  await serialize(tabId, async () => {
    const tab = tabOf(tabId);
    const before = await load(tabId);
    const now = Date.now();
    const state =
      type === 'nunchi:doc-start'
        ? startDocument(tab, tabId, url, relayDocId, now)
        : showDocument(tab, tabId, url, relayDocId, now);
    if (documentId) adoptDocument(state, documentId, true);
    await attachPending(state, documentId);
    await switched(state, before);
  });
}

/** A frame document that announced itself, and the URL of its tab then. */
interface AnnouncedFrame {
  tabId: number;
  frameId: number;
  documentId: string | undefined;
  relayDocId: string;
  tabUrl: string | undefined;
}

function withoutHash(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/**
 * The browser's id of the top-level document that contains a frame document; undefined where the
 * browser does not tell: Firefox (which has no prerendering), a frame that is gone, a blob: or
 * javascript: document, which Chromium knows nothing about. A document that is gone can have left its frame
 * with another one, whose containers are the same.
 */
async function topDocumentOf(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
): Promise<string | undefined> {
  const navigation = ext.webNavigation as typeof ext.webNavigation | undefined;
  let id = documentId;
  let at = frameId;
  for (let depth = 0; id && navigation && depth < MAX_FRAME_DEPTH; depth++) {
    const frame =
      (await navigation.getFrame({ documentId: id }).catch(() => undefined)) ??
      (await navigation.getFrame({ tabId, frameId: at }).catch(() => undefined));
    if (!frame) return undefined;
    if (frame.parentFrameId === -1) return frame.frameType === 'outermost_frame' ? id : undefined;
    id = frame.parentDocumentId;
    at = frame.parentFrameId;
  }
  return undefined;
}

/**
 * Puts a frame document that announced itself on the page of the top-level document that contains
 * it. When that one has not announced itself yet, the frame waits: after an activation, the page
 * the background knows may still be the one before (review finding extension-docs-1). Where the
 * browser does not tell which one it is, the frame goes to the page shown when it announced itself
 * (extension-docs-r6-3), unless the tab was at another URL by then: the tab's top-level document
 * is asked who it is first.
 */
async function placeFrame(frame: AnnouncedFrame, shownAgain: boolean): Promise<void> {
  const { tabId, frameId, documentId, relayDocId, tabUrl } = frame;
  // Queued now, behind the announcements that came before this one and ahead of any after it.
  const shownThen = serialize(tabId, async () => {
    const state = await load(tabId);
    return state && { topDoc: state.topDoc, url: state.url };
  });
  const top = await topDocumentOf(tabId, frameId, documentId);
  let then = (await shownThen)?.topDoc;
  if (top === undefined && tabUrl !== undefined) {
    const shown = (await shownThen)?.url;
    if (shown !== undefined && withoutHash(shown) !== withoutHash(tabUrl)) {
      await Promise.race([
        confirmShown(tabId),
        new Promise<void>((resolve) => setTimeout(resolve, ANNOUNCE_TIMEOUT_MS)),
      ]);
      // The page shown now, whichever that is.
      then = undefined;
    }
  }
  const place = () =>
    serialize(tabId, async () => {
      const tab = tabOf(tabId);
      const before = await load(tabId);
      let state = before;
      const kept =
        shownAgain && !state?.frames.includes(relayDocId)
          ? previousPageOfFrame(tab, relayDocId)
          : undefined;
      if (kept) {
        // A frame of a kept page came back from the back/forward cache, so that page did too,
        // even though its top-level document did not say so.
        state = showDocument(tab, tabId, kept.url, kept.topDoc, Date.now());
        await switched(state, before);
      } else if (
        top === undefined ? then && state?.topDoc !== then : state?.topDocumentId !== top
      ) {
        const page = tab.previous.find((p) =>
          top === undefined ? p.topDoc === then : p.topDocumentId === top,
        );
        if (page) {
          registerFrame(page, relayDocId, documentId);
          await storePrevious(tabId);
          return true;
        }
        // Its page was shown before, and is not kept any more.
        if (top === undefined && then) return true;
        if (top !== undefined && (!state || state.topDocumentId !== undefined)) return false;
      }
      // Without a better answer, a frame document belongs to the page shown.
      if (state) {
        registerFrame(state, relayDocId, documentId);
        await attachPending(state, documentId);
        persist(state);
      }
      return true;
    });
  let next = pageShown(tabId);
  if (await place()) return;
  // Its batches wait for a while; the frame itself until its page announces itself after all.
  const later = async () => {
    do {
      await next;
      next = pageShown(tabId);
    } while (!(await place()));
  };
  await Promise.race([
    later(),
    new Promise<void>((resolve) => setTimeout(resolve, ANNOUNCE_TIMEOUT_MS)),
  ]);
}

/**
 * Asks the tab's top-level document who it is and shows its page if the tab's state is about
 * another one. The answer does not depend on DOM events, which a page can erase or stop.
 */
async function confirmShown(tabId: number): Promise<void> {
  const asked = pageChanges.get(tabId) ?? 0;
  let answer: WhoAnswer | undefined;
  try {
    const question: WhoMessage = { type: 'nunchi:who' };
    answer = (await ext.tabs.sendMessage(tabId, question, { frameId: 0 })) as WhoAnswer | undefined;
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
  const { mine, rest } = takeRequests(waiting, documentId, Date.now());
  pendingRequests.set(state.tabId, rest);
  if (rest.length !== waiting.length) await storePending(state.tabId);
  let added = false;
  for (const request of mine) added = addLocalRequest(state, request) || added;
  if (added) await update(state);
}

/** Holds a request until its document announces itself; stored, so a restart keeps it. */
async function hold(tabId: number, request: LocalRequest): Promise<void> {
  await load(tabId);
  pendingRequests.set(tabId, holdRequest(pendingRequests.get(tabId) ?? [], request, Date.now()));
  await storePending(tabId);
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
  // Its document is still being placed.
  await placing.get(String(message.relayDocId))?.catch(() => {});
  await serialize(tabId, async () => {
    const tab = tabOf(tabId);
    let state = await load(tabId);
    const source = batchSource(
      tab,
      { frameId, documentId, lifecycle: sender.documentLifecycle },
      String(message.relayDocId),
    );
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
  // The popup must never show another page's findings, so the tab is asked first; a page that
  // cannot answer in time gets the page stored for the tab, not a popup that never fills (review
  // finding extension-docs-r3-5). The answer still updates the tab when it comes.
  await Promise.race([
    confirmShown(tabId),
    new Promise<void>((resolve) => setTimeout(resolve, WHO_TIMEOUT_MS)),
  ]);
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
        void onDocument(tabId, frameId, sender.documentId, message, sender.tab?.url);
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
  if (details.tabId < 0 || details.type === 'main_frame') return undefined;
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
    prerender: prerendering(details),
  };
  const tabId = details.tabId;
  if (request.prerender) {
    // Not shown yet: the page announces itself when it is, and then takes these requests. The
    // browser does not repeat them after the activation.
    if (request.documentId) void serialize(tabId, () => hold(tabId, request));
    return undefined;
  }
  void serialize(tabId, async () => {
    const state = await load(tabId);
    const known = request.documentId;
    if (known && !state?.documentIds.includes(known)) {
      // A document of a kept page (one being left makes requests while it unloads), or one that
      // has not announced itself yet.
      const kept = tabOf(tabId).previous.find((page) => page.documentIds.includes(known));
      if (!kept) await hold(tabId, request);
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

// A URL change is a new document, a return from the back/forward cache, the activation of a
// prerendered page, or a same-document navigation; the first three normally announce themselves,
// and this covers the ones that cannot. Only the top-level document is asked: a message to a
// document in the back/forward cache makes some browsers drop it from there.
ext.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url !== undefined) void confirmShown(tabId);
});

ext.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  loaded.delete(tabId);
  pageChanges.delete(tabId);
  nextShown.delete(tabId);
  pendingRequests.delete(tabId);
  queues.delete(tabId);
  lastBadge.delete(tabId);
  lastNotified.delete(tabId);
  clearTimeout(persistTimers.get(tabId));
  persistTimers.delete(tabId);
  ext.storage.session
    .remove([storageKey(tabId), previousKey(tabId), pendingKey(tabId)])
    .catch(() => {});
  void withStorage(async () => {
    const index = await previousIndex();
    if (index.delete(tabId)) await saveIndex(index);
  });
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
