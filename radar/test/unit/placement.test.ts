/**
 * Where inline code belongs (review findings radar-2, radar-r3-3): the frames Radar records of a
 * visit (frames.ts) and the placement read from them (placement.ts). No browser: the tracker is
 * driven with fake frames, and placements are read from records written by hand.
 */

import { describe, expect, it } from 'vitest';
import {
  type DocumentFrame,
  type FrameRecord,
  FrameTracker,
  MAX_FRAME_URLS,
  type TrackedFrame,
  type TrackedPage,
} from '../../src/frames.ts';
import { Placements } from '../../src/placement.ts';
import { MAX_URL_LENGTH } from '../../src/serving.ts';

const PAGE = 'https://shop.example/';
const WIDGET = 'https://widget.vendor.test/frame.html';
const DATA = 'data:text/html;base64,PHA+';

class FakeFrame implements TrackedFrame {
  #url: string;
  #parent: FakeFrame | null;
  readonly #page: FakePage;

  constructor(page: FakePage, url: string, parent: FakeFrame | null) {
    this.#page = page;
    this.#url = url;
    this.#parent = parent;
  }

  url(): string {
    return this.#url;
  }

  parentFrame(): FakeFrame | null {
    return this.#parent;
  }

  page(): FakePage {
    return this.#page;
  }

  /** Commits a document with this URL. */
  go(url: string): void {
    this.#url = url;
  }

  /** Removes the frame from its page, as Playwright reports a detached frame. */
  detach(): void {
    this.#parent = null;
  }
}

class FakePage implements TrackedPage {
  readonly main: FakeFrame;
  readonly #frames: FakeFrame[] = [];

  constructor(url = 'about:blank') {
    this.main = new FakeFrame(this, url, null);
    this.#frames.push(this.main);
  }

  mainFrame(): FakeFrame {
    return this.main;
  }

  frames(): FakeFrame[] {
    return [...this.#frames];
  }

  attach(parent: FakeFrame, url = ''): FakeFrame {
    const frame = new FakeFrame(this, url, parent);
    this.#frames.push(frame);
    return frame;
  }
}

/** A visited tab on PAGE with Radar tracking it. */
function visitedTab(): { tracker: FrameTracker; tab: FakePage } {
  const tracker = new FrameTracker();
  const tab = new FakePage();
  tracker.page(tab);
  tab.main.go(PAGE);
  tracker.navigated(tab.main);
  return { tracker, tab };
}

/** A frame attached to `parent` and committing these documents in turn. */
function framed(tracker: FrameTracker, tab: FakePage, parent: FakeFrame, ...urls: string[]) {
  const frame = tab.attach(parent);
  tracker.frame(frame);
  for (const url of urls) {
    frame.go(url);
    tracker.navigated(frame);
  }
  return frame;
}

const ID = (n: number) => n.toString(16).padStart(16, '0');

describe('FrameTracker (radar-2)', () => {
  it("records each frame's tab, container, top-level document and the sites it held", () => {
    const { tracker, tab } = visitedTab();
    const widget = framed(tracker, tab, tab.main, WIDGET, `${WIDGET}?again`, DATA);
    framed(tracker, tab, widget, 'about:srcdoc');
    const popup = new FakePage();
    tracker.page(popup);
    // The visited tab's blank start page is Radar's, not a document of the visit; a popup's is not.
    expect(tracker.frames).toEqual([
      { page: 0, urls: [PAGE] },
      { page: 0, parent: 0, containerEntry: 0, container: PAGE, top: PAGE, urls: [WIDGET, DATA] },
      {
        page: 0,
        parent: 1,
        containerEntry: 1,
        container: DATA,
        top: PAGE,
        urls: ['about:srcdoc'],
      },
      { page: 1, urls: ['about:blank'] },
    ]);
  });

  it('binds a document to the frame of its first batch, and keeps its URL only if Radar saw it', () => {
    const { tracker, tab } = visitedTab();
    const widget = framed(tracker, tab, tab.main, WIDGET);
    expect(tracker.report(ID(1), PAGE, tab.main)).toBe(true);
    // A widget's batch that claims the page's URL (finding radar-2 path d).
    expect(tracker.report(ID(2), PAGE, widget)).toBe(true);
    expect(tracker.report(ID(3), `${WIDGET}#top`, widget)).toBe(true);
    // A frame still on its initial empty document shows no URL (a javascript: URL child, v6).
    const empty = framed(tracker, tab, widget);
    expect(tracker.report(ID(4), 'about:blank', empty)).toBe(true);
    expect(tracker.report(ID(5), PAGE, framed(tracker, tab, widget))).toBe(true);
    expect(tracker.documents()).toEqual([
      { id: ID(1), frame: 0, entry: 0, url: PAGE },
      { id: ID(2), frame: 1, entry: 0 },
      { id: ID(3), frame: 1, entry: 0, url: `${WIDGET}#top` },
      { id: ID(4), frame: 2, entry: -1, url: 'about:blank' },
      { id: ID(5), frame: 3, entry: -1 },
    ]);
    const p = new Placements({
      url: PAGE,
      frames: tracker.frames,
      documentFrames: tracker.documents(),
    });
    // Both reported while their frames were on the initial document the widget made.
    expect(p.of(ID(4))).toMatchObject({ serving: 'third-party-frame', documentUrl: WIDGET });
    expect(p.of(ID(5))).toMatchObject({ serving: 'third-party-frame', documentUrl: WIDGET });
  });

  it('drops the batches of a document that reported from another frame', () => {
    const { tracker, tab } = visitedTab();
    const widget = framed(tracker, tab, tab.main, WIDGET);
    expect(tracker.report(ID(1), PAGE, tab.main)).toBe(true);
    expect(tracker.report(ID(1), PAGE, widget)).toBe(false);
    expect(tracker.report(ID(1), PAGE, tab.main)).toBe(true);
    expect(tracker.misrouted).toBe(1);
    expect(tracker.documents()).toEqual([{ id: ID(1), frame: 0, entry: 0, url: PAGE }]);
  });

  it('keeps page-chosen ids apart from object keys (radar-r3-1)', () => {
    const { tracker, tab } = visitedTab();
    expect(tracker.report('constructor', PAGE, tab.main)).toBe(true);
    expect(tracker.report('__proto__', PAGE, tab.main)).toBe(true);
    expect(tracker.documents().map((d) => d.id)).toEqual(['constructor', '__proto__']);
  });

  it('cannot place a frame detached before Radar saw it, but keeps one it saw', () => {
    const { tracker, tab } = visitedTab();
    const seen = framed(tracker, tab, tab.main, WIDGET);
    seen.detach();
    const unseen = tab.attach(tab.main, WIDGET);
    unseen.detach();
    expect(tracker.frame(unseen)).toBeUndefined();
    expect(tracker.report(ID(1), WIDGET, seen)).toBe(true);
    expect(tracker.report(ID(2), WIDGET, unseen)).toBe(true);
    expect(tracker.documents()).toEqual([
      { id: ID(1), frame: 1, entry: 0, url: WIDGET },
      { id: ID(2) },
    ]);
  });

  it("cannot place a frame whose containers no longer reach its tab's main frame", () => {
    const { tracker, tab } = visitedTab();
    const outer = tab.attach(tab.main, WIDGET);
    const inner = tab.attach(outer, 'about:blank');
    outer.detach();
    expect(tracker.frame(inner)).toBeUndefined();
    expect(tracker.frames).toHaveLength(1);
  });

  it('notes a bounded number of sites per frame, and where a document came in that history', () => {
    const { tracker, tab } = visitedTab();
    const hopping = framed(tracker, tab, tab.main);
    for (let i = 0; i < MAX_FRAME_URLS + 8; i++) {
      hopping.go(i % 2 === 0 ? WIDGET : 'https://other.example/');
      tracker.navigated(hopping);
    }
    expect(tracker.frames[1]?.urls).toHaveLength(MAX_FRAME_URLS);
    expect(tracker.frames[1]?.urlsCut).toBe(true);
    // Past the cut, where a document came is not known, nor where a frame inside it was.
    expect(tracker.report(ID(9), hopping.url(), hopping)).toBe(true);
    expect(tracker.documents()).toEqual([{ id: ID(9), frame: 1, url: hopping.url() }]);
    framed(tracker, tab, hopping);
    expect(tracker.frames[2]?.containerEntry).toBeUndefined();
  });

  // Review finding radar-r4-3: a document URL cut shorter than the URLs of its code no longer
  // matches them, and its code loses its hash and vendor match.
  it('records every document without a URL, and whether a frame had a source', () => {
    const { tracker, tab } = visitedTab();
    const blank = framed(tracker, tab, tab.main, 'about:blank');
    // A move within the document is not another document.
    for (const url of ['about:blank#top', 'about:blank', 'about:blank']) {
      blank.go(url);
      tracker.navigated(blank);
    }
    expect(tracker.frames[1]).toMatchObject({
      urls: ['about:blank', 'about:blank', 'about:blank'],
    });
    expect(tracker.frames[1]?.sourced).toBeUndefined();
    const sourced = tab.attach(tab.main);
    tracker.frame(sourced);
    tracker.requested(sourced);
    expect(tracker.frames[2]?.sourced).toBe(true);
    // A frame first seen when it commits is registered once.
    const late = tab.attach(tab.main, 'about:blank');
    tracker.navigated(late);
    expect(tracker.frames[3]?.urls).toEqual(['about:blank']);
    tracker.requested(late);
    tracker.requested(tab.main);
    expect(tracker.frames[3]?.sourced).toBeUndefined();
    expect(tracker.frames[0]?.sourced).toBeUndefined();
  });

  // Review finding radar-r4-1, sixth round.
  it('keeps no credentials of a URL, so a cut leaves the host', () => {
    const { tracker, tab } = visitedTab();
    const popup = new FakePage(`http://shop.example:${'0'.repeat(2200)}@ads.example/p.html`);
    tracker.page(popup);
    const child = popup.attach(popup.main, 'about:srcdoc');
    tracker.frame(child);
    framed(tracker, tab, tab.main, 'http://user@ads.example/x');
    expect(tracker.frames.slice(1)).toMatchObject([
      { urls: ['http://ads.example/p.html'] },
      { container: 'http://ads.example/p.html', top: 'http://ads.example/p.html' },
      { urls: ['http://ads.example/x'] },
    ]);
  });

  it('keeps a document URL as long as the observer sends it, and cuts frame URLs', () => {
    const { tracker, tab } = visitedTab();
    const long = framed(tracker, tab, tab.main, `https://long.example/${'a'.repeat(3000)}`);
    expect(tracker.frames[1]?.urls[0]).toHaveLength(MAX_URL_LENGTH);
    expect(tracker.report(ID(1), long.url(), long)).toBe(true);
    expect(tracker.documents()[0]?.url).toBe(long.url());
  });
});

/** Placements of a visit of PAGE with these frames and reporting documents. */
function placements(frames: FrameRecord[], documents: DocumentFrame[], url = PAGE): Placements {
  return new Placements({ url, frames, documentFrames: documents });
}

const top = (...urls: string[]): FrameRecord => ({ page: 0, urls });
/** A frame of the visited tab in frame `parent`, first seen while that showed its entry `at`. */
const inFrame = (parent: number, container: string, urls: string[], at = 0): FrameRecord => ({
  page: 0,
  parent,
  containerEntry: at,
  container,
  top: PAGE,
  urls,
});
const ADS = 'https://ads.example/creative.html';

describe('Placements (radar-2, radar-r3-3, radar-r4-1)', () => {
  it("places the page's own code inline and a widget frame's code with the widget", () => {
    const p = placements(
      [top(PAGE), inFrame(0, PAGE, [WIDGET]), inFrame(0, PAGE, ['https://static.shop.example/f'])],
      [
        { id: 'page', frame: 0, entry: 0, url: PAGE },
        { id: 'widget', frame: 1, entry: 0, url: WIDGET },
        { id: 'static', frame: 2, entry: 0, url: 'https://static.shop.example/f' },
      ],
    );
    expect(p.ownSites).toEqual(new Set(['shop.example']));
    expect(p.landingUrl).toBe(PAGE);
    expect(p.of('page')).toEqual({
      serving: 'inline',
      documentUrl: PAGE,
      url: PAGE,
      pageUrl: PAGE,
    });
    expect(p.of('widget')).toEqual({
      serving: 'third-party-frame',
      documentUrl: WIDGET,
      url: WIDGET,
      pageUrl: PAGE,
    });
    expect(p.of('static').serving).toBe('inline');
  });

  it("places a document whose claim Radar did not see only with its frame's container (path d)", () => {
    const p = placements(
      [
        top(PAGE),
        inFrame(0, PAGE, [WIDGET]),
        inFrame(0, PAGE, [`${PAGE}frame`]),
        inFrame(0, PAGE, []),
      ],
      [
        // Sent while the frame showed the widget: the widget's, or the batch of one it replaced.
        { id: 'forged', frame: 1, entry: 0 },
        { id: 'own-frame', frame: 2, entry: 0 },
        // Sent from the frame's initial document, which the page made.
        { id: 'initial', frame: 3, entry: -1 },
      ],
    );
    expect(p.of('forged').serving).toBe('unknown-document');
    expect(p.of('own-frame').serving).toBe('inline');
    expect(p.of('initial')).toMatchObject({ serving: 'inline', documentUrl: PAGE });
  });

  it("gives a frame's first document, its srcdoc, and what the page's own frames hold, to its container", () => {
    const p = placements(
      [
        top(PAGE),
        inFrame(0, PAGE, ['about:srcdoc']),
        inFrame(1, 'about:srcdoc', ['about:blank'], 0),
        inFrame(0, PAGE, [WIDGET]),
        inFrame(3, WIDGET, ['about:srcdoc']),
        inFrame(4, 'about:srcdoc', ['about:blank']),
        inFrame(0, PAGE, ['about:blank', DATA]),
      ],
      [
        { id: 'own-srcdoc', frame: 1, entry: 0, url: 'about:srcdoc' },
        { id: 'own-blank', frame: 2, entry: 0, url: 'about:blank' },
        { id: 'widget-srcdoc', frame: 4, entry: 0, url: 'about:srcdoc' },
        { id: 'widget-blank', frame: 5, entry: 0, url: 'about:blank' },
        // An empty ad frame its container wrote into: document.open() gave it another URL.
        { id: 'widget-written', frame: 5, entry: 0 },
        { id: 'own-data', frame: 6, entry: 1, url: DATA },
      ],
    );
    expect(p.of('own-srcdoc')).toMatchObject({ serving: 'inline', documentUrl: PAGE });
    expect(p.of('own-blank')).toMatchObject({ serving: 'inline', documentUrl: PAGE });
    expect(p.of('own-data')).toMatchObject({ serving: 'inline', documentUrl: PAGE });
    for (const id of ['widget-srcdoc', 'widget-blank', 'widget-written']) {
      expect(p.of(id), id).toMatchObject({ serving: 'third-party-frame', documentUrl: WIDGET });
    }
  });

  // Review finding radar-r6-3: a page above the container may navigate the frame too.
  it('gives a later document without a URL to no one when a page above is of another site', () => {
    const blank = 'about:blank';
    const p = placements(
      [
        top(PAGE),
        inFrame(0, PAGE, [WIDGET]),
        // The page sent the widget's child to a blank document of its own, or to data:.
        inFrame(1, WIDGET, [blank, blank]),
        inFrame(1, WIDGET, [blank, DATA]),
        inFrame(1, WIDGET, [DATA]),
        // Or before the child's own source was there.
        { ...inFrame(1, WIDGET, [blank]), sourced: true },
        // Below a child like that, nothing is known either.
        inFrame(2, blank, [blank], 1),
      ],
      [
        { id: 'blank', frame: 2, entry: 1, url: blank },
        { id: 'unseen', frame: 2, entry: 1 },
        { id: 'data', frame: 3, entry: 1, url: DATA },
        { id: 'only-data', frame: 4, entry: 0, url: DATA },
        { id: 'sourced', frame: 5, entry: 0, url: blank },
        { id: 'below', frame: 6, entry: 0, url: blank },
      ],
    );
    for (const id of ['blank', 'unseen', 'data', 'only-data', 'sourced', 'below']) {
      expect(p.of(id), id).toEqual({ serving: 'unknown-document' });
    }
  });

  it('looks at what a frame held before the document it shows, also for a claim Radar did not see', () => {
    const p = placements(
      [top(PAGE), inFrame(0, PAGE, [WIDGET, `${PAGE}return`])],
      [{ id: 'late', frame: 1, entry: 1 }],
    );
    expect(p.of('late').serving).toBe('unknown-document');
  });

  it('places documents below many frames without a URL in bounded time', () => {
    const blanks = ['about:blank', 'about:blank'];
    const frames: FrameRecord[] = [top(PAGE), inFrame(0, PAGE, blanks)];
    for (let i = 1; i < 40; i++) frames.push(inFrame(i, 'about:blank', blanks, 1));
    const p = placements(frames, [{ id: 'deep', frame: 40, entry: 1, url: 'about:blank' }]);
    const started = Date.now();
    expect(p.of('deep').serving).toBe('inline');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  // Review finding radar-r4-1, sixth round: credentials can take up all of a URL that is cut.
  it('attributes nothing to a URL cut before its host ended', () => {
    const forged = `http://shop.example:${'0'.repeat(MAX_URL_LENGTH)}`.slice(0, MAX_URL_LENGTH);
    const p = placements(
      [
        top(PAGE),
        { page: 1, urls: [forged] },
        { page: 1, parent: 1, containerEntry: 0, container: forged, top: forged, urls: [] },
      ],
      [
        { id: 'popup', frame: 1, entry: 0, url: forged },
        { id: 'child', frame: 2, entry: -1, url: 'about:blank' },
      ],
    );
    expect(p.of('popup').serving).toBe('unknown-document');
    expect(p.of('child').serving).toBe('unknown-document');
  });

  it("leaves a document to no one when its frame held another site's document before it (path a)", () => {
    const p = placements(
      [
        top(PAGE),
        inFrame(0, PAGE, [WIDGET, DATA]),
        inFrame(0, PAGE, [WIDGET, 'https://other.example/', 'about:blank']),
      ],
      [
        // A widget that navigated itself to data:, or the page that navigated it there.
        { id: 'self-data', frame: 1, entry: 1, url: DATA },
        { id: 'unseen', frame: 1, entry: 1 },
        { id: 'several', frame: 2, entry: 2, url: 'about:blank' },
      ],
    );
    expect(p.of('self-data').serving).toBe('unknown-document');
    expect(p.of('unseen').serving).toBe('unknown-document');
    expect(p.of('several').serving).toBe('unknown-document');
  });

  // Review finding radar-r4-1 and the round-4 attack on radar-2: a widget whose child frame later
  // shows a page of the site (a 3-D Secure return URL).
  it("does not give the site a widget's document that its frame later replaced with a page of the site", () => {
    const p = placements(
      [
        top(PAGE),
        inFrame(0, PAGE, [WIDGET]),
        inFrame(1, WIDGET, ['about:srcdoc', `${PAGE}3ds-return`]),
        inFrame(1, WIDGET, [`${PAGE}cb`]),
        inFrame(1, WIDGET, [`${PAGE}favicon.ico`, DATA]),
      ],
      [
        { id: 'srcdoc', frame: 2, entry: 0, url: 'about:srcdoc' },
        // The child's initial about:blank, before it loaded the site's page; also a forged batch.
        { id: 'initial', frame: 3, entry: -1, url: 'about:blank' },
        { id: 'forged', frame: 3, entry: -1 },
        // The site's page, put into the widget's child: the widget chose it.
        { id: 'return', frame: 2, entry: 1, url: `${PAGE}3ds-return` },
        // A data: document after a page of the site: either could have made it.
        { id: 'data', frame: 4, entry: 1, url: DATA },
      ],
    );
    for (const id of ['srcdoc', 'initial', 'forged']) {
      expect(p.of(id), id).toMatchObject({ serving: 'third-party-frame', documentUrl: WIDGET });
    }
    expect(p.of('return').serving).toBe('unknown-document');
    expect(p.of('data').serving).toBe('unknown-document');
  });

  // Review finding radar-r4-1, reverse: the site's own code in a helper frame's initial
  // about:blank was credited to the ad that loaded into the frame afterwards.
  it("gives the site its own code in a helper frame's first document, whatever loads there later", () => {
    const p = placements(
      [top(PAGE), inFrame(0, PAGE, ['about:blank', ADS, 'about:blank']), inFrame(0, PAGE, [ADS])],
      [
        { id: 'helper', frame: 1, entry: 0 },
        { id: 'before-any', frame: 2, entry: -1, url: 'about:blank' },
        { id: 'ad', frame: 1, entry: 1, url: ADS },
        { id: 'after-ad', frame: 1, entry: 2, url: 'about:blank' },
      ],
    );
    expect(p.of('helper')).toMatchObject({ serving: 'inline', documentUrl: PAGE });
    expect(p.of('before-any')).toMatchObject({ serving: 'inline', documentUrl: PAGE });
    expect(p.of('ad')).toMatchObject({ serving: 'third-party-frame', documentUrl: ADS });
    expect(p.of('after-ad').serving).toBe('unknown-document');
  });

  it("never counts the site's own page as its code when another site's frame contains it", () => {
    const p = placements(
      [top(PAGE), inFrame(0, PAGE, [WIDGET]), inFrame(1, WIDGET, [`${PAGE}embed`])],
      [{ id: 'own-in-widget', frame: 2, entry: 0, url: `${PAGE}embed` }],
    );
    expect(p.of('own-in-widget').serving).toBe('unknown-document');
  });

  // Review findings radar-r5-2 and radar-r4-1, fifth round: a widget embeds a page of the site,
  // and runs its code in that page's own child frame, which it may navigate.
  it("never counts code below a page of the site inside another site's frame", () => {
    const inner = `${PAGE}inner.html`;
    const nested = (urls: string[], at = 0) => [
      top(PAGE),
      inFrame(0, PAGE, [WIDGET]),
      inFrame(1, WIDGET, [inner]),
      inFrame(2, inner, urls, at),
    ];
    for (const [urls, doc] of [
      [['about:blank'], { id: 'd', frame: 3, entry: 0, url: DATA }],
      [['about:blank'], { id: 'd', frame: 3, entry: 0, url: 'about:blank' }],
      [[inner, DATA], { id: 'd', frame: 3, entry: 1, url: DATA }],
      // A batch the widget forged there.
      [[inner, 'about:blank'], { id: 'd', frame: 3, entry: 1 }],
      [[inner], { id: 'd', frame: 3, entry: 0, url: inner }],
    ] as [string[], DocumentFrame][]) {
      const placed = placements(nested(urls), [doc]).of('d');
      expect(placed.serving, `${urls} ${doc.url}`).toBe('unknown-document');
    }
    // The site's own frames inside each other are its own.
    const own = [top(PAGE), inFrame(0, PAGE, [inner]), inFrame(1, inner, ['about:srcdoc'])];
    const doc = { id: 'd', frame: 2, entry: 0, url: 'about:srcdoc' };
    expect(placements(own, [doc]).of('d').serving).toBe('inline');
    // Nothing is known of a frame whose parent was not recorded.
    const { parent: _parent, ...orphan } = inFrame(1, inner, ['about:srcdoc']);
    const cut = [top(PAGE), inFrame(0, PAGE, [inner]), orphan];
    expect(placements(cut, [doc]).of('d').serving).toBe('unknown-document');
  });

  // Review finding radar-2, fifth round.
  it('tells the customers of a shared host apart', () => {
    const page = 'https://a.github.io/';
    const other = 'https://b.github.io/fp.html';
    const frame = { page: 0, parent: 0, containerEntry: 0, container: page, top: page };
    const p = placements(
      [top(page), { ...frame, urls: [other] }],
      [{ id: 'd', frame: 1, entry: 0, url: other }],
      page,
    );
    expect(p.of('d').serving).toBe('third-party-frame');
    expect(p.ownSites).toEqual(new Set(['a.github.io']));
  });

  it("never counts a redirect hop's site as the site's own (path b)", () => {
    const bounce = 'https://bounce.vendor.test/b';
    const home = 'https://hop.example/home';
    const frames = (...main: string[]): FrameRecord[] => [
      top(...main),
      {
        page: 0,
        parent: 0,
        containerEntry: main.length - 1,
        container: home,
        top: home,
        urls: ['https://bounce.vendor.test/f'],
      },
    ];
    // HTTP redirects through the hop commit no document of it.
    const http = placements(
      frames(home),
      [
        { id: 'home', frame: 0, entry: 0, url: home },
        { id: 'frame', frame: 1, entry: 0, url: 'https://bounce.vendor.test/f' },
      ],
      'https://hop.example/',
    );
    expect(http.ownSites).toEqual(new Set(['hop.example']));
    expect(http.of('home').serving).toBe('inline');
    expect(http.of('frame').serving).toBe('third-party-frame');
    // A hop page that committed and sent the visit on.
    const client = placements(
      frames(bounce, home),
      [
        { id: 'bounce', frame: 0, entry: 0, url: bounce },
        { id: 'frame', frame: 1, entry: 0, url: 'https://bounce.vendor.test/f' },
      ],
      'https://hop.example/',
    );
    expect(client.ownSites).toEqual(new Set(['hop.example']));
    expect(client.landingUrl).toBe(bounce);
    expect(client.of('bounce').serving).toBe('third-party-page');
    expect(client.of('frame').serving).toBe('third-party-frame');
  });

  it("counts the site the target's HTTP redirects led to as its own while the visit stayed", () => {
    const landing = 'https://www.shop-global.example/';
    const stayed = placements([top(landing)], [{ id: 'd', frame: 0, entry: 0, url: landing }]);
    expect(stayed.ownSites).toEqual(new Set(['shop.example', 'shop-global.example']));
    expect(stayed.of('d')).toMatchObject({ serving: 'inline', pageUrl: landing });
    const left = placements(
      [top(landing, 'https://elsewhere.example/')],
      [{ id: 'd', frame: 0, entry: 0, url: landing }],
    );
    expect(left.ownSites).toEqual(new Set(['shop.example']));
    expect(left.of('d').serving).toBe('third-party-page');
  });

  it('does not count a page the visit navigated to later, nor frames of its site (path c)', () => {
    const signin = 'https://login.vendor.test/signin';
    const login = 'https://login.vendor.test/frame.html';
    const p = placements(
      [top(PAGE, signin), inFrame(0, PAGE, [login])],
      [
        { id: 'page', frame: 0, entry: 0, url: PAGE },
        { id: 'login-frame', frame: 1, entry: 0, url: login },
        { id: 'signin', frame: 0, entry: 1, url: signin },
        // A batch of the main frame whose URL Radar did not see: it held two sites.
        { id: 'unseen', frame: 0, entry: 1 },
      ],
    );
    expect(p.of('page').serving).toBe('inline');
    expect(p.of('login-frame').serving).toBe('third-party-frame');
    expect(p.of('signin')).toEqual({
      serving: 'third-party-page',
      documentUrl: signin,
      url: signin,
      pageUrl: signin,
    });
    expect(p.of('unseen').serving).toBe('unknown-document');
  });

  it("does not count the site's own document inside another site's page", () => {
    const popup = 'https://ads.vendor.test/pop';
    const p = placements(
      [
        top(PAGE),
        { page: 1, urls: [popup] },
        {
          page: 1,
          parent: 1,
          containerEntry: 0,
          container: popup,
          top: popup,
          urls: [`${PAGE}embed`],
        },
        { page: 1, urls: ['about:blank'] },
        { page: 2, urls: [`${PAGE}help`] },
        {
          page: 1,
          parent: 1,
          containerEntry: 0,
          container: popup,
          top: popup,
          urls: ['https://cdn.vendor.test/x'],
        },
      ],
      [
        { id: 'popup', frame: 1, entry: 0, url: popup },
        { id: 'own-in-popup', frame: 2, entry: 0, url: `${PAGE}embed` },
        // A popup its opener wrote (v8): nothing says whose code it ran.
        { id: 'written', frame: 3, entry: 0, url: 'about:blank' },
        { id: 'own-popup', frame: 4, entry: 0, url: `${PAGE}help` },
        { id: 'vendor-in-popup', frame: 5, entry: 0, url: 'https://cdn.vendor.test/x' },
      ],
    );
    expect(p.of('popup').serving).toBe('third-party-page');
    expect(p.of('own-in-popup').serving).toBe('third-party-page');
    expect(p.of('vendor-in-popup').serving).toBe('third-party-page');
    expect(p.of('written').serving).toBe('unknown-document');
    expect(p.of('own-popup').serving).toBe('inline');
  });

  it('cannot place documents it has no frame for, nor any in runs recorded before frames were', () => {
    const p = placements(
      [
        top(PAGE),
        'junk' as unknown as FrameRecord,
        { page: 0, container: PAGE, urls: [] } as FrameRecord,
      ],
      [
        { id: 'no-frame' },
        { id: 'junk', frame: 1 },
        { id: 'half', frame: 2 },
        { id: 'missing', frame: 9 },
        { id: 'constructor', frame: 0, entry: 0, url: PAGE },
      ],
    );
    expect(p.recorded).toBe(true);
    for (const id of ['no-frame', 'junk', 'half', 'missing', 'unknown', '__proto__']) {
      expect(p.of(id).serving).toBe('unknown-document');
    }
    expect(p.of('constructor').serving).toBe('inline');
    const legacy = new Placements({ url: PAGE, frameParents: { d: [PAGE] } } as { url: string });
    expect(legacy.recorded).toBe(false);
    expect(legacy.of('d').serving).toBe('unknown-document');
    expect(new Placements({ url: PAGE, frames: {}, documentFrames: [] }).recorded).toBe(false);
  });

  it('places only documents whose own URL Radar saw in runs that recorded no positions', () => {
    const p = placements(
      [
        top(PAGE),
        { page: 0, parent: 0, container: PAGE, top: PAGE, urls: [WIDGET] },
        { page: 0, parent: 0, container: PAGE, top: PAGE, urls: ['about:srcdoc'] },
      ],
      [
        { id: 'widget', frame: 1, url: WIDGET },
        { id: 'srcdoc', frame: 2, url: 'about:srcdoc' },
      ],
    );
    expect(p.of('widget').serving).toBe('third-party-frame');
    expect(p.of('srcdoc').serving).toBe('unknown-document');
  });

  it('places what the tracker recorded of a forged batch with the frame it came from', () => {
    const { tracker, tab } = visitedTab();
    const widget = framed(tracker, tab, tab.main, WIDGET);
    tracker.report(ID(1), PAGE, tab.main);
    tracker.report(ID(2), PAGE, widget);
    const p = new Placements({
      url: PAGE,
      frames: tracker.frames,
      documentFrames: tracker.documents(),
    });
    expect(p.of(ID(1)).serving).toBe('inline');
    // Sent while the frame showed the widget: never the page's.
    expect(p.of(ID(2)).serving).toBe('unknown-document');
  });
});
