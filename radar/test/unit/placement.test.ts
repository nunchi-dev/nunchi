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
  MAX_URL_LENGTH,
  type TrackedFrame,
  type TrackedPage,
} from '../../src/frames.ts';
import { Placements } from '../../src/placement.ts';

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
      { page: 0, parent: 0, container: PAGE, top: PAGE, urls: [WIDGET, DATA] },
      { page: 0, parent: 1, container: DATA, top: PAGE, urls: ['about:srcdoc'] },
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
      { id: ID(1), frame: 0, url: PAGE },
      { id: ID(2), frame: 1 },
      { id: ID(3), frame: 1, url: `${WIDGET}#top` },
      { id: ID(4), frame: 2, url: 'about:blank' },
      { id: ID(5), frame: 3 },
    ]);
    const p = new Placements({
      url: PAGE,
      frames: tracker.frames,
      documentFrames: tracker.documents(),
    });
    expect(p.of(ID(4))).toEqual({ serving: 'third-party-frame', documentUrl: WIDGET });
    expect(p.of(ID(5)).serving).toBe('unknown-document');
  });

  it('drops the batches of a document that reported from another frame', () => {
    const { tracker, tab } = visitedTab();
    const widget = framed(tracker, tab, tab.main, WIDGET);
    expect(tracker.report(ID(1), PAGE, tab.main)).toBe(true);
    expect(tracker.report(ID(1), PAGE, widget)).toBe(false);
    expect(tracker.report(ID(1), PAGE, tab.main)).toBe(true);
    expect(tracker.misrouted).toBe(1);
    expect(tracker.documents()).toEqual([{ id: ID(1), frame: 0, url: PAGE }]);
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
    expect(tracker.documents()).toEqual([{ id: ID(1), frame: 1, url: WIDGET }, { id: ID(2) }]);
  });

  it("cannot place a frame whose containers no longer reach its tab's main frame", () => {
    const { tracker, tab } = visitedTab();
    const outer = tab.attach(tab.main, WIDGET);
    const inner = tab.attach(outer, 'about:blank');
    outer.detach();
    expect(tracker.frame(inner)).toBeUndefined();
    expect(tracker.frames).toHaveLength(1);
  });

  it('notes a bounded number of sites per frame, and cuts long URLs', () => {
    const { tracker, tab } = visitedTab();
    const hopping = framed(tracker, tab, tab.main);
    for (let i = 0; i < MAX_FRAME_URLS + 8; i++) {
      hopping.go(i % 2 === 0 ? WIDGET : 'https://other.example/');
      tracker.navigated(hopping);
    }
    expect(tracker.frames[1]?.urls).toHaveLength(MAX_FRAME_URLS);
    expect(tracker.frames[1]?.urlsCut).toBe(true);
    const long = framed(tracker, tab, tab.main, `https://long.example/${'a'.repeat(3000)}`);
    expect(tracker.frames[2]?.urls[0]).toHaveLength(MAX_URL_LENGTH);
    expect(tracker.report(ID(1), long.url(), long)).toBe(true);
    expect(tracker.documents()[0]?.url).toHaveLength(MAX_URL_LENGTH);
  });
});

/** Placements of a visit of PAGE with these frames and reporting documents. */
function placements(frames: FrameRecord[], documents: DocumentFrame[], url = PAGE): Placements {
  return new Placements({ url, frames, documentFrames: documents });
}

const top = (...urls: string[]): FrameRecord => ({ page: 0, urls });
const inFrame = (parent: number, container: string, ...urls: string[]): FrameRecord => ({
  page: 0,
  parent,
  container,
  top: PAGE,
  urls,
});

describe('Placements (radar-2, radar-r3-3)', () => {
  it("places the page's own code inline and a widget frame's code with the widget", () => {
    const p = placements(
      [top(PAGE), inFrame(0, PAGE, WIDGET), inFrame(0, PAGE, 'https://static.shop.example/f')],
      [
        { id: 'page', frame: 0, url: PAGE },
        { id: 'widget', frame: 1, url: WIDGET },
        { id: 'static', frame: 2, url: 'https://static.shop.example/f' },
      ],
    );
    expect(p.ownSites).toEqual(new Set(['shop.example']));
    expect(p.of('page')).toEqual({ serving: 'inline', documentUrl: PAGE, url: PAGE });
    expect(p.of('widget')).toEqual({
      serving: 'third-party-frame',
      documentUrl: WIDGET,
      url: WIDGET,
    });
    expect(p.of('static').serving).toBe('inline');
  });

  it("reads a document whose claim Radar did not see from its frame's sites (path d)", () => {
    const p = placements(
      [
        top(PAGE),
        inFrame(0, PAGE, WIDGET),
        inFrame(0, PAGE, WIDGET, 'https://other.example/'),
        inFrame(0, PAGE, `${PAGE}frame`, WIDGET),
        inFrame(0, PAGE),
      ],
      [
        { id: 'forged', frame: 1 },
        { id: 'two-sites', frame: 2 },
        { id: 'own-then-widget', frame: 3 },
        { id: 'nothing-seen', frame: 4 },
      ],
    );
    expect(p.of('forged')).toEqual({ serving: 'third-party-frame', documentUrl: WIDGET });
    expect(p.of('two-sites').serving).toBe('unknown-document');
    // It may have been either site's document, or one Radar saw nothing of.
    expect(p.of('own-then-widget').serving).toBe('unknown-document');
    expect(p.of('nothing-seen').serving).toBe('unknown-document');
  });

  it('gives a document without a URL the party of the site its frame held (path a)', () => {
    const p = placements(
      [top(PAGE), inFrame(0, PAGE, WIDGET, DATA), inFrame(0, PAGE, WIDGET, DATA)],
      [
        // Verified as the data: document, and not verified.
        { id: 'self-data', frame: 1, url: DATA },
        { id: 'unseen', frame: 2 },
      ],
    );
    expect(p.of('self-data')).toEqual({ serving: 'third-party-frame', documentUrl: WIDGET });
    expect(p.of('unseen')).toEqual({ serving: 'third-party-frame', documentUrl: WIDGET });
  });

  it("gives a document without a URL its container's party when its frame held no other site", () => {
    const p = placements(
      [
        top(PAGE),
        inFrame(0, PAGE, 'about:srcdoc'),
        inFrame(1, 'about:srcdoc', 'about:blank'),
        inFrame(0, PAGE, WIDGET),
        inFrame(3, WIDGET, 'about:srcdoc', DATA),
        inFrame(4, DATA, 'about:blank'),
      ],
      [
        { id: 'own-srcdoc', frame: 1, url: 'about:srcdoc' },
        { id: 'own-blank', frame: 2, url: 'about:blank' },
        { id: 'widget-data', frame: 4, url: DATA },
        { id: 'widget-blank', frame: 5, url: 'about:blank' },
      ],
    );
    expect(p.of('own-srcdoc')).toEqual({ serving: 'inline', documentUrl: PAGE });
    expect(p.of('own-blank')).toEqual({ serving: 'inline', documentUrl: PAGE });
    expect(p.of('widget-data')).toEqual({ serving: 'third-party-frame', documentUrl: WIDGET });
    expect(p.of('widget-blank')).toEqual({ serving: 'third-party-frame', documentUrl: WIDGET });
  });

  it('cannot place a document without a URL when its frame held several sites, or too many', () => {
    const p = placements(
      [
        top(PAGE),
        inFrame(0, PAGE, WIDGET, 'https://other.example/', 'about:blank'),
        { ...inFrame(0, PAGE, 'about:blank'), urlsCut: true },
      ],
      [
        { id: 'several', frame: 1, url: 'about:blank' },
        { id: 'cut', frame: 2, url: 'about:blank' },
        { id: 'cut-unseen', frame: 2 },
      ],
    );
    expect(p.of('several').serving).toBe('unknown-document');
    expect(p.of('cut').serving).toBe('unknown-document');
    expect(p.of('cut-unseen').serving).toBe('unknown-document');
  });

  it("never counts a redirect hop's site as the site's own (path b)", () => {
    const bounce = 'https://bounce.vendor.test/b';
    const home = 'https://hop.example/home';
    const frames = (...main: string[]): FrameRecord[] => [
      top(...main),
      { page: 0, parent: 0, container: home, top: home, urls: ['https://bounce.vendor.test/f'] },
    ];
    const documents: DocumentFrame[] = [
      { id: 'home', frame: 0, url: home },
      { id: 'frame', frame: 1, url: 'https://bounce.vendor.test/f' },
      { id: 'bounce', frame: 0, url: bounce },
    ];
    // HTTP redirects through the hop commit no document of it.
    const http = placements(frames(home), documents, 'https://hop.example/');
    expect(http.ownSites).toEqual(new Set(['hop.example']));
    expect(http.of('home').serving).toBe('inline');
    expect(http.of('frame').serving).toBe('third-party-frame');
    // A hop page that committed and sent the visit on.
    const client = placements(frames(bounce, home), documents, 'https://hop.example/');
    expect(client.ownSites).toEqual(new Set(['hop.example']));
    expect(client.of('bounce').serving).toBe('third-party-page');
    expect(client.of('frame').serving).toBe('third-party-frame');
  });

  it("counts the site the target's HTTP redirects led to as its own while the visit stayed", () => {
    const landing = 'https://www.shop-global.example/';
    const stayed = placements([top(landing)], [{ id: 'd', frame: 0, url: landing }]);
    expect(stayed.ownSites).toEqual(new Set(['shop.example', 'shop-global.example']));
    expect(stayed.of('d').serving).toBe('inline');
    const left = placements(
      [top(landing, 'https://elsewhere.example/')],
      [{ id: 'd', frame: 0, url: landing }],
    );
    expect(left.ownSites).toEqual(new Set(['shop.example']));
    expect(left.of('d').serving).toBe('third-party-page');
  });

  it('does not count a page the visit navigated to later, nor frames of its site (path c)', () => {
    const signin = 'https://login.vendor.test/signin';
    const login = 'https://login.vendor.test/frame.html';
    const p = placements(
      [top(PAGE, signin), inFrame(0, PAGE, login)],
      [
        { id: 'page', frame: 0, url: PAGE },
        { id: 'login-frame', frame: 1, url: login },
        { id: 'signin', frame: 0, url: signin },
        // A batch of the main frame whose URL Radar did not see: it held two sites.
        { id: 'unseen', frame: 0 },
      ],
    );
    expect(p.of('page').serving).toBe('inline');
    expect(p.of('login-frame').serving).toBe('third-party-frame');
    expect(p.of('signin')).toEqual({
      serving: 'third-party-page',
      documentUrl: signin,
      url: signin,
    });
    expect(p.of('unseen').serving).toBe('unknown-document');
  });

  it("does not count the site's own document inside another site's page", () => {
    const popup = 'https://ads.vendor.test/pop';
    const p = placements(
      [
        top(PAGE),
        { page: 1, urls: [popup] },
        { page: 1, parent: 1, container: popup, top: popup, urls: [`${PAGE}embed`] },
        { page: 1, urls: ['about:blank'] },
        { page: 2, urls: [`${PAGE}help`] },
        { page: 1, parent: 1, container: popup, top: popup, urls: ['https://cdn.vendor.test/x'] },
      ],
      [
        { id: 'popup', frame: 1, url: popup },
        { id: 'own-in-popup', frame: 2, url: `${PAGE}embed` },
        // A popup its opener wrote (v8): nothing says whose code it ran.
        { id: 'written', frame: 3, url: 'about:blank' },
        { id: 'own-popup', frame: 4, url: `${PAGE}help` },
        { id: 'vendor-in-popup', frame: 5, url: 'https://cdn.vendor.test/x' },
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
        { id: 'constructor', frame: 0, url: PAGE },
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
    expect(p.of(ID(2))).toEqual({ serving: 'third-party-frame', documentUrl: WIDGET });
  });
});
