/**
 * Where the code a document ran belongs, read from what Radar observed of the visit's frames
 * (frames.ts) rather than from what pages say about their documents (review findings radar-2,
 * radar-r3-3). Placement rules:
 *
 * 1. A document's party is the site of its URL only when its first batch claimed the URL Radar
 *    saw for its frame. Otherwise it is the one site of every document its frame held, if there
 *    is one; else Radar cannot tell.
 * 2. A document without a URL of its own (about:blank, about:srcdoc, data:) belongs to the
 *    document that contains its frame, as long as the frame never held a document of another
 *    site: one that did may have made it (a widget that navigates itself to data:), so the
 *    document then belongs to that site, or to no one Radar can tell if there were several. A
 *    top-level document without a URL (a popup written by its opener) cannot be placed.
 * 3. Code is the site's own (`inline`) only when its document is of the same site as the
 *    top-level document that contained it (itself, for a top-level document), and that top-level
 *    document is one of the site's own pages: of the target's site, or of the site the target's
 *    HTTP redirects led to if the visit stayed on that site. A redirect hop is never one of them:
 *    HTTP hops commit no document, and a page that sent the visit on to another site (a
 *    client-side hop) counts only if it is of the target's site. Nor is a page the visit
 *    navigated to later.
 *
 * Runs recorded before frames were (review round 3 of Radar v0) place nothing: their inline code
 * is `unknown-document`.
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
}

export const UNKNOWN_PLACEMENT: DocumentPlacement = { serving: 'unknown-document' };
const UNKNOWN = UNKNOWN_PLACEMENT;
/** Frames walked up through containers without a URL of their own. */
const MAX_DEPTH = 64;

interface Party {
  site: string;
  url: string;
}

export class Placements {
  /** False for runs recorded before frames were: nothing can be placed. */
  readonly recorded: boolean;
  /** The sites of the visit's own top-level pages (rule 3). */
  readonly ownSites: ReadonlySet<string>;
  /** Undefined where a stored entry is not a frame record. */
  readonly #frames: readonly (FrameRecord | undefined)[];
  readonly #documents: ReadonlyMap<string, DocumentFrame>;
  readonly #cache = new Map<string, DocumentPlacement>();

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
    const frame = doc?.frame === undefined ? undefined : this.#frames[doc.frame];
    if (!doc || doc.frame === undefined || !frame) return UNKNOWN;
    const own = doc.url === undefined ? undefined : party(doc.url);
    const who =
      doc.url === undefined
        ? this.#unseenParty(doc.frame)
        : (own ?? this.#urlLessParty(doc.frame, 0));
    if (!who) return UNKNOWN;
    const placed = (serving: InlineServing): DocumentPlacement => ({
      serving,
      documentUrl: who.url,
      ...(own && doc.url ? { url: doc.url } : {}),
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
    return placed(this.ownSites.has(top.site) ? 'inline' : 'third-party-page');
  }

  /** Rule 2: the party of a document without a URL of its own in this frame. */
  #urlLessParty(index: number, depth: number): Party | undefined {
    const frame = this.#frames[index];
    if (!frame || frame.container === undefined || depth > MAX_DEPTH) return undefined;
    const container =
      party(frame.container) ??
      (frame.parent === undefined ? undefined : this.#urlLessParty(frame.parent, depth + 1));
    if (!container || frame.urlsCut) return undefined;
    const others = distinct(
      frame.urls.map(party).filter((p) => p !== undefined && p.site !== container.site),
    );
    if (others.length === 0) return container;
    return others.length === 1 ? others[0] : undefined;
  }

  /** Rule 1: the party of a document whose URL Radar did not see, from what its frame held. */
  #unseenParty(index: number): Party | undefined {
    const frame = this.#frames[index];
    if (!frame || frame.urlsCut) return undefined;
    const held = frame.urls.map(party);
    const parties = held.filter((p) => p !== undefined);
    if (held.length > parties.length) {
      const urlLess = this.#urlLessParty(index, 0);
      if (!urlLess) return undefined;
      parties.push(urlLess);
    }
    const sites = distinct(parties);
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
  if (v.urlsCut === true) frame.urlsCut = true;
  return frame;
}

function documentFrame(value: unknown): DocumentFrame | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string') return undefined;
  const doc: DocumentFrame = { id: v.id };
  if (typeof v.frame === 'number') doc.frame = v.frame;
  if (typeof v.url === 'string') doc.url = v.url;
  return doc;
}
