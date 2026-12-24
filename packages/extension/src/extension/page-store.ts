/**
 * Per-tab page state: the events observed since the top-level document started, and the findings
 * derived from them. A page is the top-level document together with the frame documents that
 * started while it was shown; batches from other documents (an earlier page's frames, a page that
 * is prerendering) are not accepted. Pure functions; the background script owns persistence and
 * side effects.
 */

import { analyze } from '../core/analyze.ts';
import type { DocRef, ObserverBatch, PageEvent } from '../core/events.ts';
import { type Finding, observedTechniques, severityRank } from '../core/findings.ts';
import { isTupleOrigin } from '../core/site.ts';
import { DETECTOR_VERSION } from '../core/version.ts';
import { startedWorkers } from '../core/workers.ts';
import type { PageView } from './messages.ts';
import type { NotifyLevel } from './settings.ts';

/** Events kept per page. Later events are counted in `dropped`. */
export const MAX_PAGE_EVENTS = 6000;
/**
 * Characters of JSON the events of a page may take, each document they came from counted once.
 * Later events are counted in `dropped`, so one page cannot fill session storage (review finding
 * extension-docs-r4-2).
 */
export const MAX_PAGE_CHARS = 1_500_000;
/**
 * Frame documents remembered per page. A long-lived page can start many more (ad refreshes,
 * scratch frames), so the least recently used are forgotten first.
 */
export const MAX_PAGE_FRAMES = 500;
/**
 * Documents (observer document ids) remembered per page, with the owner each one's first batch
 * had. The ids are the page's own, so a page that keeps making new ones would otherwise grow the
 * list without end; the least recently used are forgotten first.
 */
export const MAX_PAGE_DOCUMENTS = 2 * MAX_PAGE_FRAMES;
/**
 * Pages kept per tab besides the current one, for a return from the back/forward cache, which
 * keeps about as many documents per tab.
 */
export const MAX_PREVIOUS_PAGES = 6;
/**
 * Characters of JSON the kept pages of one tab may take in session storage, and those of all tabs
 * together, so the pages the tabs show have room there (review finding extension-docs-r3-4).
 * Chromium allows about 3.4 million of them in all: it counts some three bytes for each, of 10 MB.
 * Kept pages beyond it stay in memory only and are lost when the background is restarted.
 */
export const MAX_STORED_PREVIOUS_CHARS = 500_000;
export const MAX_STORED_PREVIOUS_TOTAL_CHARS = 1_500_000;
/** `doc.id` of events reported by the background's webRequest listener. */
export const WEB_REQUEST_DOC = 'webRequest';

export interface PageState {
  v: 1;
  tabId: number;
  url: string;
  startedAt: number;
  /** Relay id of the top-level document; batches from an earlier top document are ignored. */
  topDoc: string;
  /** Relay ids of the frame documents that started under this top-level document, oldest use first. */
  frames: string[];
  /** Browser document ids (Chromium) of the top-level document and those frames, oldest use first. */
  documentIds: string[];
  /** Browser document id of the top-level document, which is never forgotten. */
  topDocumentId?: string;
  events: PageEvent[];
  dropped: number;
  suppressed: Record<string, number>;
  /** Observer document ids the page's batches came from, oldest use first (`MAX_PAGE_DOCUMENTS`). */
  documents: string[];
  /**
   * The relay and owner (origin, sandboxed) each document's first batch had, by document id. A
   * document keeps them, so that it is one document, stored and counted once.
   */
  owners?: Record<string, DocumentOwner>;
  findings: Finding[];
  /** Finding ids already announced by a notification for this page. */
  notified: string[];
  /** Characters of JSON the events and their documents take (see `MAX_PAGE_CHARS`). */
  chars?: number;
}

/** The relay a document's first batch came through, and the origin the browser or relay gave it. */
export interface DocumentOwner {
  relay: string;
  origin?: string;
  sandboxed?: true;
}

/** A page as it is stored: its events name their document by its place in `docs`. */
export interface StoredPage extends Omit<PageState, 'events'> {
  docs: DocRef[];
  events: (Omit<PageEvent, 'doc'> & { doc: number })[];
}

/** JSON characters of an event without its document. */
function eventChars(event: PageEvent): number {
  return JSON.stringify({ ...event, doc: undefined }).length;
}

/** One document as stored: the same id through another relay is another document. */
function docKey(doc: DocRef): string {
  return `${doc.id} ${doc.url} ${doc.origin ?? ''}${doc.sandboxed ? ' sandboxed' : ''}`;
}

/** JSON characters of a page's events and, once each, their documents. */
function pageChars(events: readonly PageEvent[]): number {
  const docs = new Set<string>();
  let chars = 0;
  for (const event of events) {
    chars += eventChars(event);
    const key = docKey(event.doc);
    if (!docs.has(key)) {
      docs.add(key);
      chars += JSON.stringify(event.doc).length;
    }
  }
  return chars;
}

export function newPage(tabId: number, url: string, topDoc: string, now: number): PageState {
  return {
    v: 1,
    tabId,
    url,
    startedAt: now,
    topDoc,
    frames: [],
    documentIds: [],
    events: [],
    dropped: 0,
    suppressed: {},
    documents: [],
    findings: [],
    notified: [],
  };
}

/**
 * Moves `id` to the end of `ids` as the most recently used, and forgets the least recently used
 * ids beyond `max`, except `keep`.
 */
function touch(ids: string[], id: string, max: number, keep?: string): void {
  const at = ids.indexOf(id);
  if (at === ids.length - 1 && at >= 0) return;
  if (at >= 0) ids.splice(at, 1);
  ids.push(id);
  for (let i = 0; ids.length > max && i < ids.length; ) {
    if (ids[i] === keep) i += 1;
    else ids.splice(i, 1);
  }
}

/** Remembers a frame document that started while this page was shown. */
export function registerFrame(state: PageState, relayDocId: string, documentId?: string): void {
  touch(state.frames, relayDocId, MAX_PAGE_FRAMES);
  if (documentId) adoptDocument(state, documentId);
}

/**
 * Records the browser's id of one of the page's documents (Chromium `documentId`), or marks it as
 * recently used. `top` is for the top-level document.
 */
export function adoptDocument(state: PageState, documentId: string, top = false): void {
  if (top) state.topDocumentId = documentId;
  touch(state.documentIds, documentId, MAX_PAGE_FRAMES + 1, state.topDocumentId);
}

/**
 * Counts the events of a batch from the page shown that has no place on it: a frame the page
 * forgot, or one whose start was never announced.
 */
export function countLost(state: PageState, batch: ObserverBatch): void {
  state.dropped += batch.events.length + (batch.dropped ?? 0);
}

/** Characters of an origin the background accepts; a longer one is not an origin a browser gives. */
export const MAX_ORIGIN_LENGTH = 2048;

/**
 * The origin of the document a batch came from: the browser's word where it gives one
 * (`MessageSender.origin`, Chromium), else the relay's, which reads it in the isolated world
 * (Firefox). Only a serialized origin is taken: `null` for an opaque one, or a scheme and a host.
 */
export function documentOrigin(fromBrowser: unknown, fromRelay: unknown): string | undefined {
  for (const value of [fromBrowser, fromRelay]) {
    if (typeof value !== 'string' || value.length > MAX_ORIGIN_LENGTH) continue;
    if (value === 'null' || isTupleOrigin(value)) return value;
  }
  return undefined;
}

/**
 * Whose code runs in the document a batch came from. That is its origin, except for a sandboxed
 * `srcdoc` document: its own origin is opaque (`null`), but only the frame that holds it can write
 * it, so the code is that frame's. The relay tells that frame's origin only for such a document.
 */
export function documentOwner(
  origin: string | undefined,
  parentOrigin: unknown,
): { origin?: string; sandboxed?: true } {
  if (origin === undefined) return {};
  if (
    origin === 'null' &&
    typeof parentOrigin === 'string' &&
    parentOrigin.length <= MAX_ORIGIN_LENGTH &&
    isTupleOrigin(parentOrigin)
  ) {
    return { origin: parentOrigin, sandboxed: true };
  }
  return { origin };
}

/**
 * Appends a batch. Returns false when the batch is not from this page: from an earlier top-level
 * document, or from a frame document that did not start under this one.
 */
export function addBatch(
  state: PageState,
  batch: ObserverBatch,
  source: {
    relayDocId: string;
    top: boolean;
    origin?: string | undefined;
    sandboxed?: true | undefined;
  },
): boolean {
  if (source.top) {
    if (state.topDoc === '') state.topDoc = source.relayDocId;
    else if (source.relayDocId !== state.topDoc) return false;
  } else if (state.frames.includes(source.relayDocId)) {
    touch(state.frames, source.relayDocId, MAX_PAGE_FRAMES);
  } else {
    return false;
  }
  for (const [key, count] of Object.entries(batch.suppressed ?? {})) {
    state.suppressed[key] = (state.suppressed[key] ?? 0) + count;
  }
  state.dropped += batch.dropped ?? 0;
  // The document's origin comes from the browser or the relay, never from the batch. A document
  // keeps the one its first batch had, so that it is one document, stored and counted once, but
  // only for batches through the same relay: the id is the page's own.
  state.owners ??= {};
  const known = Object.hasOwn(state.owners, batch.doc.id) ? state.owners[batch.doc.id] : undefined;
  // The same id through another relay is another document, with its own owner and its own size.
  const other = known !== undefined && known.relay !== source.relayDocId;
  let owner: { origin?: string | undefined; sandboxed?: true | undefined } = source;
  if (known !== undefined && !other) owner = known;
  else if (known === undefined) {
    const entry: DocumentOwner = { relay: source.relayDocId };
    if (source.origin !== undefined) entry.origin = source.origin;
    if (source.sandboxed) entry.sandboxed = true;
    state.owners[batch.doc.id] = entry;
  }
  const doc: DocRef = { id: batch.doc.id, url: batch.doc.url, top: batch.doc.top };
  if (owner.origin !== undefined) doc.origin = owner.origin;
  if (owner.sandboxed && owner.origin !== undefined) doc.sandboxed = true;
  const events = batch.events.map((event) => ({ ...event, doc }));
  // The observer's report of a request replaces the webRequest listener's report of the same
  // request, which usually arrives first.
  const urls = new Set(
    events.filter((e) => e.kind === 'net.request').map((e) => String(e.data.url)),
  );
  if (urls.size > 0) {
    state.events = state.events.filter(
      (e) => !(e.doc.id === WEB_REQUEST_DOC && urls.has(String(e.data.url))),
    );
    delete state.chars;
  }
  const seen = state.documents.includes(doc.id);
  if (!seen && state.documents.length >= MAX_PAGE_DOCUMENTS) {
    // A forgotten document's events stay; a later batch of it counts its document again.
    for (const id of state.documents.splice(0, state.documents.length - MAX_PAGE_DOCUMENTS + 1)) {
      delete state.owners[id];
    }
  }
  touch(state.documents, doc.id, MAX_PAGE_DOCUMENTS);
  if (!seen) {
    state.chars = (state.chars ?? pageChars(state.events)) + JSON.stringify(doc).length;
  }
  addEvents(state, events);
  if (other) delete state.chars;
  return true;
}

export function addEvents(state: PageState, events: readonly PageEvent[]): void {
  let chars = state.chars ?? pageChars(state.events);
  let added = 0;
  for (const event of events) {
    const size = eventChars(event);
    if (state.events.length >= MAX_PAGE_EVENTS || chars + size > MAX_PAGE_CHARS) break;
    state.events.push(event);
    chars += size;
    added += 1;
  }
  state.chars = chars;
  state.dropped += events.length - added;
  state.findings = analyze({ pageUrl: state.url, events: state.events }).map(
    // Stored with the page, so without the complete lists of events.
    ({ events: _events, basis: _basis, ...finding }) => finding,
  );
}

/** Findings that should trigger a notification now, given the user's setting. */
export function pendingNotifications(state: PageState, level: NotifyLevel): Finding[] {
  if (level === 'off') return [];
  return state.findings.filter(
    (f) =>
      f.confidence !== 'low' &&
      !state.notified.includes(f.id) &&
      (level === 'all' || f.severity === 'high'),
  );
}

export interface Badge {
  text: string;
  color: string;
  count: number;
}

export function badgeFor(state: PageState | undefined): Badge {
  const findings = state?.findings.filter((f) => f.confidence !== 'low') ?? [];
  const count = observedTechniques(findings).length;
  const worst = findings.reduce((max, f) => Math.max(max, severityRank(f.severity)), 0);
  return {
    text: count > 0 ? String(count) : '',
    color: worst >= 3 ? '#B91C1C' : '#B45309',
    count,
  };
}

export function toView(state: PageState): PageView {
  const evidence: Record<number, PageEvent> = {};
  for (const finding of state.findings) {
    for (const index of finding.evidence) {
      const event = state.events[index];
      if (event) evidence[index] = event;
    }
  }
  return {
    tabId: state.tabId,
    url: state.url,
    startedAt: state.startedAt,
    findings: state.findings,
    techniques: observedTechniques(state.findings),
    evidence,
    eventCount: state.events.length,
    dropped: state.dropped,
    documents: state.documents.length,
    workers: startedWorkers(state.events, state.suppressed),
    detectorVersion: DETECTOR_VERSION,
  };
}

/** A page as it is stored, without a copy of its document in every event. */
export function toStored(state: PageState): StoredPage {
  const docs: DocRef[] = [];
  const places = new Map<string, number>();
  const events = state.events.map((event) => {
    const key = docKey(event.doc);
    let place = places.get(key);
    if (place === undefined) {
      place = docs.push(event.doc) - 1;
      places.set(key, place);
    }
    return { ...event, doc: place };
  });
  return { ...state, docs, events };
}

/** Accepts a stored state only if it has the current shape. */
export function restorePage(raw: unknown): PageState | undefined {
  const stored = raw as (Partial<Omit<PageState, 'events'>> & { docs?: unknown }) | undefined;
  const list = (raw as { events?: unknown } | undefined)?.events;
  if (stored?.v !== 1 || !Array.isArray(list) || typeof stored.url !== 'string') {
    return undefined;
  }
  const docs: unknown[] = Array.isArray(stored.docs) ? stored.docs : [];
  const url = stored.url;
  // Pages stored before events named their document by its place still have it in each event.
  const events = (list as (Omit<PageEvent, 'doc'> & { doc: unknown })[]).map((event) => ({
    ...event,
    doc: ((typeof event.doc === 'number' ? docs[event.doc] : event.doc) as DocRef | undefined) ?? {
      id: '',
      url,
      top: true,
    },
  }));
  const { docs: _docs, ...rest } = stored;
  const state = { ...rest, events } as PageState;
  if (!Array.isArray(state.frames)) state.frames = [];
  if (!Array.isArray(state.documentIds)) state.documentIds = [];
  if (!Array.isArray(state.documents)) state.documents = [];
  if (state.documents.length > MAX_PAGE_DOCUMENTS) {
    state.documents = state.documents.slice(-MAX_PAGE_DOCUMENTS);
  }
  if (typeof state.owners !== 'object' || state.owners === null) delete state.owners;
  else {
    const kept = new Set(state.documents);
    for (const id of Object.keys(state.owners)) if (!kept.has(id)) delete state.owners[id];
  }
  return state;
}

/** The pages of one tab: the one shown and the last few before it. */
export interface TabPages {
  current: PageState | undefined;
  previous: PageState[];
}

/** The kept pages to store, newest first, as many as fit `maxChars` of JSON. */
export function previousToStore(
  tab: TabPages,
  maxChars: number = MAX_STORED_PREVIOUS_CHARS,
): StoredPage[] {
  const stored: StoredPage[] = [];
  let chars = 0;
  for (const page of tab.previous) {
    const form = toStored(page);
    chars += JSON.stringify(form).length;
    if (chars > maxChars) break;
    stored.push(form);
  }
  return stored;
}

/** How much one tab's stored kept pages take, as the background tracks it across tabs. */
export interface StoredPrevious {
  tabId: number;
  chars: number;
  /** When they were stored (ms since the epoch). */
  at: number;
}

/**
 * Room for one tab's kept pages within the budget of all tabs. Other tabs' kept pages are removed
 * from storage, least recently stored first; when that is not enough, this tab stores fewer of its
 * own, oldest left out first. `sizes` are the JSON sizes of the pages it would store, newest first.
 */
export function budgetStoredPrevious(
  others: readonly StoredPrevious[],
  sizes: readonly number[],
  maxTotal: number = MAX_STORED_PREVIOUS_TOTAL_CHARS,
): { evict: number[]; keep: number } {
  let total = 0;
  for (const other of others) total += other.chars;
  for (const size of sizes) total += size;
  const evict: number[] = [];
  for (const other of [...others].sort((a, b) => a.at - b.at)) {
    if (total <= maxTotal) break;
    evict.push(other.tabId);
    total -= other.chars;
  }
  let keep = sizes.length;
  while (keep > 0 && total > maxTotal) {
    keep -= 1;
    total -= sizes[keep] ?? 0;
  }
  return { evict, keep };
}

/** The index of stored kept pages as stored, valid entries only. */
export function restoreStoredPrevious(raw: unknown): StoredPrevious[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is StoredPrevious =>
      typeof e === 'object' &&
      e !== null &&
      typeof (e as StoredPrevious).tabId === 'number' &&
      typeof (e as StoredPrevious).chars === 'number' &&
      typeof (e as StoredPrevious).at === 'number',
  );
}

/** Accepts stored kept pages of the current shape. */
export function restorePrevious(raw: unknown): PageState[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((page) => restorePage(page) ?? []).slice(0, MAX_PREVIOUS_PAGES);
}

/** The kept page a frame document started under, if it is one of them. */
export function previousPageOfFrame(tab: TabPages, relayDocId: string): PageState | undefined {
  return tab.previous.find((page) => page.frames.includes(relayDocId));
}

/**
 * Who sent a batch, as the pages see it. Chromium gives frame id 0 only to the tab's primary main
 * frame: a top-level document that is being left (`pending_deletion`) or entering the
 * back/forward cache (`cached`) reports another frame id, and its last batch, sent during
 * pagehide, would be taken for a frame's (review finding extension-docs-r3-3). Such a sender is the
 * top-level document of the page whose top-level browser document id it has.
 */
export function batchSource(
  tab: TabPages,
  sender: { frameId: number; documentId?: string | undefined; lifecycle?: string | undefined },
  relayDocId: string,
): { relayDocId: string; top: boolean; lifecycle?: string | undefined } {
  const documentId = sender.documentId;
  const leavingTop =
    sender.frameId !== 0 &&
    sender.lifecycle !== undefined &&
    sender.lifecycle !== 'active' &&
    documentId !== undefined &&
    (tab.current?.topDocumentId === documentId ||
      tab.previous.some((page) => page.topDocumentId === documentId));
  return { relayDocId, top: sender.frameId === 0 || leavingTop, lifecycle: sender.lifecycle };
}

/** The kept page a document belongs to, as its top-level document or one of its frames. */
export function previousPageOf(
  tab: TabPages,
  source: { relayDocId: string; top: boolean },
): PageState | undefined {
  return source.top
    ? tab.previous.find((page) => page.topDoc === source.relayDocId)
    : previousPageOfFrame(tab, source.relayDocId);
}

/**
 * Whether a batch shows that the tab displays a top-level document the background was not told
 * about: an announcement was lost, or the background started after the page did. Chromium tells
 * the sender's lifecycle, and an active top-level document is the one the tab shows; without it
 * (Firefox) a batch may also be the last one of a page being left, so it proves nothing once the
 * tab has a page.
 */
export function showsUnannouncedDocument(
  tab: TabPages,
  source: { relayDocId: string; top: boolean; lifecycle?: string | undefined },
): boolean {
  if (!source.top) return false;
  const active = source.lifecycle === 'active';
  if (!tab.current) return active || source.lifecycle === undefined;
  return active && tab.current.topDoc !== '' && tab.current.topDoc !== source.relayDocId;
}

/** A new top-level document started in the tab; the page it replaces is kept for a while. */
export function startDocument(
  tab: TabPages,
  tabId: number,
  url: string,
  relayDocId: string,
  now: number,
): PageState {
  // Already shown: its start was announced after something else had identified it.
  if (tab.current && tab.current.topDoc === relayDocId) return tab.current;
  const state = newPage(tabId, url, relayDocId, now);
  keepPrevious(tab, undefined);
  tab.current = state;
  return state;
}

/**
 * A top-level document is shown that did not just start, usually one restored from the
 * back/forward cache: its page comes back with what was observed before, or starts afresh when it
 * is no longer known.
 */
export function showDocument(
  tab: TabPages,
  tabId: number,
  url: string,
  relayDocId: string,
  now: number,
): PageState {
  if (tab.current?.topDoc === relayDocId) return tab.current;
  const index = tab.previous.findIndex((page) => page.topDoc === relayDocId);
  const state = tab.previous[index] ?? newPage(tabId, url, relayDocId, now);
  keepPrevious(tab, index === -1 ? undefined : index);
  tab.current = state;
  return state;
}

function keepPrevious(tab: TabPages, without: number | undefined): void {
  const rest = tab.previous.filter((_, i) => i !== without);
  tab.previous = (tab.current ? [tab.current, ...rest] : rest).slice(0, MAX_PREVIOUS_PAGES);
}
