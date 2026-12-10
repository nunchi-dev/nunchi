/**
 * Where the code a document ran belongs, read from what Radar observed of the visit's frames
 * (frames.ts) rather than from what pages say about their documents (review findings radar-2,
 * radar-r3-3, radar-r4-1). Placement rules:
 *
 * 1. A document's party is the site of its URL only when its first batch claimed the URL Radar
 *    saw for its frame. Any other document of a frame (one without a URL of its own: about:blank,
 *    about:srcdoc, data:; or one whose claim Radar did not see) belongs to the document that
 *    contains the frame, and only when nothing else could have made it:
 *    - a frame's first document (the about:blank it starts with) is made by its container, and so
 *      is an about:srcdoc document, which no one else can set;
 *    - any other could also have been made by any document the frame held before it (a widget
 *      that navigated itself to data:), or the one it shows, so a frame that held another site's
 *      document leaves it to no one Radar can tell. What the frame held later cannot have made it;
 *    - and by any document above the container, which may navigate every frame below its own: the
 *      container made it only if all of them are of its site (review finding radar-r6-3).
 *    A top-level document whose claim Radar did not see is the one site its tab's frame held, if
 *    there is one; one without a URL (a popup written by its opener) cannot be placed.
 * 2. Code is the site's own (`inline`) only when its document is of the same site as the
 *    top-level document that contained it (itself, for a top-level document), when every document
 *    that contains its frame, up to the top, is of that site too (a page may navigate every frame
 *    below its own, so one anywhere inside another site's frame could have been put there, or
 *    written, by that site), and when that top-level document is one of the site's own
 *    pages: of the target's site, or of the site the target's HTTP redirects led to if the visit
 *    stayed on that site. A redirect hop is never one of them: HTTP hops commit no document, and a
 *    page that sent the visit on to another site (a client-side hop) counts only if it is of the
 *    target's site. Nor is a page the visit navigated to later.
 *
 * Runs recorded before frames were (review round 3 of Radar v0) place nothing: their inline code
 * is `unknown-document`. Runs of round 4 recorded no document positions: there, only documents
 * whose own URL Radar saw are placed.
 */

import { siteOf } from '@nunchi/extension/core';
import type { DocumentFrame, FrameRecord } from './frames.ts';
import { attributableUrl, type InlineServing } from './serving.ts';

export interface DocumentPlacement {
  serving: InlineServing;
  /** The URL the document is attributed to: its own, or that of the document its party is read from. */
  documentUrl?: string;
  /** The document's own URL, when Radar saw it (rule 1). */
  url?: string;
  /**
   * The top-level page that held the document, as Radar saw it: scripts the document loaded are
   * classified against this page (review finding radar-r4-2).
   */
  pageUrl?: string;
}

export const UNKNOWN_PLACEMENT: DocumentPlacement = { serving: 'unknown-document' };
const UNKNOWN = UNKNOWN_PLACEMENT;
/** Frames walked up through containers without a URL of their own. */
const MAX_DEPTH = 64;
const BLANK = /^about:blank(?:[?#]|$)/i;
const SRCDOC = /^about:srcdoc(?:[?#]|$)/i;

interface Party {
  site: string;
  url: string;
}

export class Placements {
  /** False for runs recorded before frames were: nothing can be placed. */
  readonly recorded: boolean;
  /** The sites of the visit's own top-level pages (rule 2). */
  readonly ownSites: ReadonlySet<string>;
  /** The first page of the visited tab: the target after its HTTP redirects. */
  readonly landingUrl: string | undefined;
  /** Undefined where a stored entry is not a frame record. */
  readonly #frames: readonly (FrameRecord | undefined)[];
  readonly #documents: ReadonlyMap<string, DocumentFrame>;
  readonly #cache = new Map<string, DocumentPlacement>();
  /** The party of each frame's container, by frame. */
  readonly #containers = new Map<number, Party | undefined>();

  constructor(record: { url: string; frames?: unknown; documentFrames?: unknown }) {
    const frames = Array.isArray(record.frames) ? record.frames.map(frameRecord) : undefined;
    const documents = Array.isArray(record.documentFrames)
      ? record.documentFrames.map(documentFrame).filter((d) => d !== undefined)
      : undefined;
    this.recorded = frames !== undefined && documents !== undefined;
    this.#frames = frames ?? [];
    this.#documents = new Map((documents ?? []).map((d) => [d.id, d]));
    const own = new Set<string>();
    const target = party(record.url);
    if (target) own.add(target.site);
    // The site the target's HTTP redirects led to: that of the visited tab's documents, if they
    // all were of one site.
    const main = this.#frames.find((f) => f?.page === 0 && f.container === undefined);
    this.landingUrl = main?.urls.find((url) => party(url) !== undefined);
    const landing = main && !main.urlsCut ? distinct(main.urls.map(party)) : [];
    if (landing.length === 1 && landing[0]) own.add(landing[0].site);
    this.ownSites = own;
  }

  /** Where the document with this id belongs. */
  of(docId: string): DocumentPlacement {
    let placement = this.#cache.get(docId);
    if (!placement) {
      placement = this.recorded ? this.#place(docId) : UNKNOWN;
      this.#cache.set(docId, placement);
    }
    return placement;
  }

  #place(docId: string): DocumentPlacement {
    const doc = this.#documents.get(docId);
    const index = doc?.frame;
    const frame = index === undefined ? undefined : this.#frames[index];
    if (!doc || index === undefined || !frame) return UNKNOWN;
    const own = doc.url === undefined ? undefined : party(doc.url);
    const who = own ?? this.#madeBy(index, doc.entry, doc.url, 0);
    if (!who) return UNKNOWN;
    const pageUrl = frame.container === undefined ? own?.url : frame.top;
    const placed = (serving: InlineServing): DocumentPlacement => ({
      serving,
      documentUrl: who.url,
      ...(own && doc.url ? { url: doc.url } : {}),
      ...(pageUrl ? { pageUrl } : {}),
    });
    if (frame.container === undefined) {
      return placed(this.ownSites.has(who.site) ? 'inline' : 'third-party-page');
    }
    const top = frame.top === undefined ? undefined : party(frame.top);
    if (!top) return UNKNOWN;
    if (who.site !== top.site) {
      // The site's own document inside another site's page is still not code the site ran.
      return placed(this.ownSites.has(who.site) ? 'third-party-page' : 'third-party-frame');
    }
    // A document of the page's site anywhere inside another site's frame could have been put
    // there, or written, by that site (rule 2; review finding radar-r5-2).
    if (!this.#containedBy(index, top.site)) return UNKNOWN;
    return placed(this.ownSites.has(top.site) ? 'inline' : 'third-party-page');
  }

  /**
   * Rule 1 for a document whose own URL names no site: one without a URL of its own (`url`, as
   * Radar saw it) or one whose claimed URL Radar did not see (no `url`). `entry` is the frame's
   * document when the first batch came.
   */
  #madeBy(
    index: number,
    entry: number | undefined,
    url: string | undefined,
    depth: number,
  ): Party | undefined {
    const frame = this.#frames[index];
    if (!frame || depth > MAX_DEPTH) return undefined;
    if (frame.container === undefined) return url === undefined ? this.#tabSite(frame) : undefined;
    if (entry === undefined) return undefined;
    const container = this.#containerParty(index, depth);
    if (!container) return undefined;
    // The frame's first document, which its container made: the one before any Radar saw it
    // commit, or the about:blank a frame without a source commits at once.
    if (entry < 0) return container;
    if (entry === 0 && BLANK.test(frame.urls[0] ?? '') && !frame.sourced) return container;
    if (frame.urls[entry] === undefined) return undefined;
    // Made by the container, or by a document the frame held until then; not by a later one.
    for (let i = 0; i <= entry; i++) {
      const before = party(frame.urls[i] ?? '');
      if (before && before.site !== container.site) return undefined;
    }
    if (url !== undefined && SRCDOC.test(url)) return container;
    // Or by one above the container.
    const above = frame.parent !== undefined && this.#containedBy(frame.parent, container.site);
    return above ? container : undefined;
  }

  /** Whether every document that contains the frame, up to the top, is of `site`. */
  #containedBy(index: number, site: string): boolean {
    let at = index;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const frame = this.#frames[at];
      if (!frame) return false;
      if (frame.container === undefined) return true;
      if (this.#containerParty(at, 0)?.site !== site || frame.parent === undefined) return false;
      at = frame.parent;
    }
    return false;
  }

  /** The party of the document that contained the frame when Radar first saw it. */
  #containerParty(index: number, depth: number): Party | undefined {
    // Once per frame: each container without a URL asks about all of those above it.
    if (this.#containers.has(index)) return this.#containers.get(index);
    const found = this.#findContainerParty(index, depth);
    this.#containers.set(index, found);
    return found;
  }

  #findContainerParty(index: number, depth: number): Party | undefined {
    const frame = this.#frames[index];
    if (frame?.container === undefined || depth > MAX_DEPTH) return undefined;
    const direct = party(frame.container);
    if (direct) return direct;
    // A container without a URL of its own is placed by the same rule.
    return frame.parent === undefined
      ? undefined
      : this.#madeBy(frame.parent, frame.containerEntry, frame.container, depth + 1);
  }

  /** The one site a top-level frame's documents had; none when it held a document without a URL. */
  #tabSite(frame: FrameRecord): Party | undefined {
    if (frame.urlsCut) return undefined;
    const held = frame.urls.map(party);
    if (held.some((p) => p === undefined)) return undefined;
    const sites = distinct(held);
    return sites.length === 1 ? sites[0] : undefined;
  }
}

/** The site a document with this URL belongs to: http(s), or the origin a blob: URL names. */
function party(url: string): Party | undefined {
  const attributable = attributableUrl(url);
  const site = attributable ? siteOf(attributable) : undefined;
  return attributable && site ? { site, url: attributable } : undefined;
}

/** One party per site, the first seen. */
function distinct(parties: readonly (Party | undefined)[]): Party[] {
  const bySite = new Map<string, Party>();
  for (const p of parties) if (p && !bySite.has(p.site)) bySite.set(p.site, p);
  return [...bySite.values()];
}

const position = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= -1 ? value : undefined;

/** A frame record as stored, or undefined if it is not one (placed as unknown). */
function frameRecord(value: unknown): FrameRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.page !== 'number' || !Array.isArray(v.urls)) return undefined;
  if (!v.urls.every((u) => typeof u === 'string')) return undefined;
  const container = typeof v.container === 'string' ? v.container : undefined;
  const top = typeof v.top === 'string' ? v.top : undefined;
  // A frame has both a container and a top-level document, or neither.
  if ((container === undefined) !== (top === undefined)) return undefined;
  const frame: FrameRecord = { page: v.page, urls: v.urls as string[] };
  if (typeof v.parent === 'number') frame.parent = v.parent;
  if (container !== undefined && top !== undefined) {
    frame.container = container;
    frame.top = top;
  }
  const containerEntry = position(v.containerEntry);
  if (containerEntry !== undefined) frame.containerEntry = containerEntry;
  if (v.urlsCut === true) frame.urlsCut = true;
  if (v.sourced === true) frame.sourced = true;
  return frame;
}

function documentFrame(value: unknown): DocumentFrame | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string') return undefined;
  const doc: DocumentFrame = { id: v.id };
  if (typeof v.frame === 'number') doc.frame = v.frame;
  const entry = position(v.entry);
  if (entry !== undefined) doc.entry = entry;
  if (typeof v.url === 'string') doc.url = v.url;
  return doc;
}
