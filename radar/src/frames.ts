/**
 * The frames of a visit as Radar sees them (review finding radar-2): which frame contained which,
 * on which tab, which sites' documents each one held, and the frame each reporting document sent
 * its batches from. Inline code is placed from this record (placement.ts), not from what a page
 * says about its documents: any frame can call the observer's binding with any batch.
 *
 * A frame's containers keep their documents for as long as the frame exists, since a frame whose
 * container navigates is removed with it, so the container and top-level URLs read when Radar
 * first sees a frame hold for its lifetime (same-document navigations aside, which keep the site).
 */

import { BATCH_LIMITS, siteOf } from '@nunchi/extension/core';
import { attributableUrl, MAX_URL_LENGTH, withoutCredentials } from './serving.ts';

/** Bounds on the record: frames, documents and sites per frame (and MAX_URL_LENGTH per URL). */
export const MAX_FRAMES = 1000;
export const MAX_DOCUMENTS = 1000;
export const MAX_FRAME_URLS = 32;
/** Containers walked up from a frame; Chromium nests far less deep. */
const MAX_DEPTH = 64;

export interface FrameRecord {
  /** The tab: 0 for the visited page, then each popup in the order Radar saw it. */
  page: number;
  /** The frame that contains this one, as an index into the visit's frames. */
  parent?: number;
  /**
   * The URL of the document that contains the frame, and of the top-level document, as Radar
   * read them when it first saw the frame. Both absent for a top-level frame.
   */
  container?: string;
  top?: string;
  /**
   * Which of the containing frame's `urls` was its document when Radar first saw this frame: -1
   * for the containing frame's first document before it committed anything Radar saw. Absent
   * when that frame's history was already cut.
   */
  containerEntry?: number;
  /**
   * The documents the frame committed, in order: their URLs, one per change of site (or from
   * a site to a document without a URL of its own: about:blank, about:srcdoc, data:).
   */
  urls: string[];
  /** The frame changed site more often than `urls` holds. */
  urlsCut?: true;
}

export interface DocumentFrame {
  /** The document id of its batches: random per document, made by the observer. */
  id: string;
  /** The frame its first batch came from; absent if Radar could not tell. */
  frame?: number;
  /** The http(s) origin Chromium gives the document (origins.ts); absent if opaque or not known. */
  origin?: string;
  /**
   * The document's URL, when its first batch claimed the URL Radar saw for that frame. Not cut
   * further than the observer's own limit, so it compares with the URLs of the code it ran.
   */
  url?: string;
}

/** What the tracker reads of a Playwright frame. */
export interface TrackedFrame {
  url(): string;
  parentFrame(): TrackedFrame | null;
  page(): TrackedPage;
}

export interface TrackedPage {
  mainFrame(): TrackedFrame;
  frames(): TrackedFrame[];
}

export class FrameTracker {
  readonly frames: FrameRecord[] = [];
  /** Batches dropped because their document had reported from another frame. */
  misrouted = 0;
  readonly #byFrame = new Map<TrackedFrame, number>();
  readonly #pages = new Map<TrackedPage, number>();
  readonly #documents = new Map<string, DocumentFrame>();

  /**
   * The documents that reported, with the frame each reported from and the origin `originOf`
   * gives for it.
   */
  documents(originOf?: (docId: string) => string | undefined): DocumentFrame[] {
    return [...this.#documents.values()].map((doc) => {
      const origin = originOf?.(doc.id);
      return origin === undefined ? { ...doc } : { ...doc, origin };
    });
  }

  /** Registers a tab (the visited page first, then popups) and the frames it already has. */
  page(page: TrackedPage): void {
    this.#tab(page);
    for (const frame of page.frames()) this.frame(frame);
  }

  /**
   * The frame's index, registering it, and the frames that contain it, when first seen. Undefined
   * for a frame detached before Radar saw it, whose containers are unknown, and past the bound.
   */
  frame(frame: TrackedFrame): number | undefined {
    const known = this.#byFrame.get(frame);
    if (known !== undefined) return known;
    if (this.frames.length >= MAX_FRAMES) return undefined;
    let page: TrackedPage;
    let top: boolean;
    let parent: TrackedFrame | null;
    try {
      page = frame.page();
      top = frame === page.mainFrame();
      parent = top ? null : frame.parentFrame();
    } catch {
      return undefined;
    }
    const entry: FrameRecord = { page: this.#tab(page), urls: [] };
    if (!top) {
      // A detached frame has no parent any more: what contained it is not known.
      if (!parent) return undefined;
      const parentIndex = this.frame(parent);
      if (parentIndex !== undefined) {
        entry.parent = parentIndex;
        const held = this.frames[parentIndex];
        if (held && !held.urlsCut) entry.containerEntry = held.urls.length - 1;
      }
      entry.container = cut(parent.url());
      // The top-level document: the main frame of the frame's tab.
      const main = page.mainFrame();
      let outermost: TrackedFrame | null = parent;
      for (let depth = 0; outermost && outermost !== main && depth < MAX_DEPTH; depth++) {
        outermost = outermost.parentFrame();
      }
      if (outermost !== main) return undefined;
      entry.top = cut(main.url());
    }
    const index = this.frames.push(entry) - 1;
    this.#byFrame.set(frame, index);
    this.#committed(entry, frame.url());
    return index;
  }

  /**
   * Notes the document a frame committed (Playwright's framenavigated, also for a move within the
   * document). Whether it is the frame's first, or of another site than the one before.
   */
  navigated(frame: TrackedFrame): boolean {
    const known = this.#byFrame.get(frame);
    const entry = known === undefined ? undefined : this.frames[known];
    if (entry) return this.#committed(entry, frame.url());
    // A frame Radar did not know yet is registered with the document it shows.
    this.frame(frame);
    return true;
  }

  #committed(entry: FrameRecord, url: string): boolean {
    if (!url) return false;
    // The visited tab opens on Radar's own blank page, where no page code runs.
    if (entry.page === 0 && entry.container === undefined && entry.urls.length === 0) {
      if (url === 'about:blank') return false;
    }
    const last = entry.urls.at(-1);
    if (last !== undefined && siteKey(last) === siteKey(url)) return false;
    if (entry.urls.length >= MAX_FRAME_URLS) {
      entry.urlsCut = true;
      return true;
    }
    entry.urls.push(cut(url));
    return true;
  }

  /**
   * Binds a batch's document to the frame that called the binding. False if the document had
   * reported from another frame: that batch did not come from the document's own observer.
   */
  report(docId: string, claimedUrl: string, frame: TrackedFrame): boolean {
    const index = this.frame(frame);
    const known = this.#documents.get(docId);
    if (known) {
      if (known.frame === index) return true;
      this.misrouted += 1;
      return false;
    }
    if (this.#documents.size >= MAX_DOCUMENTS) return true;
    const entry: DocumentFrame = { id: docId };
    if (index !== undefined) {
      entry.frame = index;
      let seen: string | undefined;
      try {
        // A frame still on its initial empty document (about:blank) shows no URL: one created
        // without a source, or with a javascript: URL.
        seen = frame.url() || 'about:blank';
      } catch {
        // Detached meanwhile.
      }
      if (seen !== undefined && withoutFragment(seen) === withoutFragment(claimedUrl)) {
        // The batch validator already bounds it, as it bounds the URLs of the code it reports.
        entry.url = claimedUrl.slice(0, BATCH_LIMITS.maxUrlLength);
      }
    }
    this.#documents.set(docId, entry);
    return true;
  }

  #tab(page: TrackedPage): number {
    const known = this.#pages.get(page);
    if (known !== undefined) return known;
    const index = this.#pages.size;
    this.#pages.set(page, index);
    return index;
  }
}

/** The site a URL's document belongs to, or one key for every document without a URL of its own. */
function siteKey(url: string): string {
  const attributable = attributableUrl(url);
  return (attributable && siteOf(attributable)) ?? '(no url)';
}

/**
 * A URL as the record keeps it: without credentials, which could take up all of it and leave a
 * host the page chose (review finding radar-r4-1), and cut.
 */
function cut(url: string): string {
  return withoutCredentials(url).slice(0, MAX_URL_LENGTH);
}

function withoutFragment(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}
