/**
 * The observer in real browsers: inject it into the fixture pages, collect its batches through a
 * binding (as Radar does) and run the detectors.
 */

import { type Browser, type BrowserType, chromium, firefox } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyze } from '../../src/core/analyze.ts';
import { parseBatch } from '../../src/core/batch.ts';
import {
  type AudioGraphData,
  type AudioNodeInfo,
  type PageEvent,
  RADAR_BINDING_NAME,
} from '../../src/core/events.ts';
import type { Finding } from '../../src/core/findings.ts';
import { startedWorkers } from '../../src/core/workers.ts';
import {
  bundleObserver,
  CHROMIUM_ARGS,
  DEAD_PROXY,
  FIREFOX_PREFS,
  pageUrl,
  routeFixtureSite,
} from './harness.ts';

let observer: string;

beforeAll(async () => {
  observer = await bundleObserver();
});

interface Observation {
  events: PageEvent[];
  /** The findings at the end of the observation. */
  findings: Finding[];
  /**
   * Every finding shown at any point of the observation (analysed after each batch, as the badge
   * is), so that a test can see one that came and went before the end.
   */
  shown: Finding[];
  page: Record<string, unknown>;
  aborted: string[];
}

/** Ids of the findings in `shown` that `keep` keeps. */
function shownIds(shown: Finding[], keep: (f: Finding) => boolean = () => true): string[] {
  return [...new Set(shown.filter(keep).map((f) => f.id))].sort();
}

async function observe(
  browser: Browser,
  name: string,
  options: { instrument?: boolean; waitMs?: number; collectAfterMs?: number } = {},
): Promise<Observation> {
  const context = await browser.newContext();
  const log = await routeFixtureSite(context);
  const events: PageEvent[] = [];
  const shown = new Map<string, Finding>();
  await context.exposeBinding(RADAR_BINDING_NAME, (_source, json: unknown) => {
    const batch = parseBatch(json);
    if (!batch) return;
    for (const event of batch.events) events.push({ ...event, doc: batch.doc });
    for (const finding of analyze({ pageUrl: pageUrl(name), events })) {
      shown.set(`${finding.id} ${finding.confidence}`, finding);
    }
  });
  if (options.instrument !== false) await context.addInitScript({ content: observer });
  const page = await context.newPage();
  await page.goto(pageUrl(name));
  if (options.collectAfterMs !== undefined) {
    await page.waitForTimeout(options.collectAfterMs);
    const session = await context.newCDPSession(page);
    await session.send('HeapProfiler.collectGarbage');
  }
  // Firefox on Linux opens each context's output stream about a second later than Chromium, and the
  // observer judges a hidden graph a second after it is read: give it that time. A test that
  // expects no finding also checks `shown`, so a wrong finding withdrawn in that time still fails.
  const slack = browser.browserType().name() === 'firefox' ? FIREFOX_AUDIO_SLACK_MS : 0;
  await page.waitForTimeout((options.waitMs ?? 1500) + slack);
  const state = await page.evaluate(async () => {
    const w = window as unknown as Record<string, unknown>;
    const fp = w.__fingerprint as Record<string, unknown> | undefined;
    if (fp?.audio) fp.audio = await fp.audio;
    return {
      silentAudio: w.__silentAudio,
      fingerprint: fp,
      benign: w.__benign,
      domFonts: w.__domFonts,
      webkitRtc: w.__webkitRtc,
    };
  });
  await page.waitForTimeout(400);
  await context.close();
  return {
    events,
    findings: analyze({ pageUrl: pageUrl(name), events }),
    shown: [...shown.values()],
    page: state as Record<string, unknown>,
    aborted: log.aborted,
  };
}

const byId = (findings: Finding[], id: string) => findings.find((f) => f.id === id);

/** The GainNode of each context, in the first audio graph snapshot taken for `reason`. */
function gainsIn(events: PageEvent[], reason: string): AudioNodeInfo[] {
  const gains = new Map<number, AudioNodeInfo>();
  for (const e of events) {
    const graph = e.data as Partial<AudioGraphData>;
    if (e.kind !== 'audio.graph' || graph.reason !== reason || graph.ctx === undefined) continue;
    const gain = graph.nodes?.find((n) => n.type === 'GainNode');
    if (gain && !gains.has(graph.ctx)) gains.set(graph.ctx, gain);
  }
  return [...gains.values()];
}

/** Extra time per page in Firefox, whose audio contexts start running later (see observe). */
const FIREFOX_AUDIO_SLACK_MS = 2000;

/**
 * Starts the browser's audio output before the tests. Firefox takes a second or more to open its
 * first output stream, and on a machine without a sound server (a CI runner) its contexts never
 * leave "suspended", so the hidden-audio tests cannot pass there.
 */
async function warmUpAudio(browser: Browser): Promise<void> {
  const page = await browser.newPage();
  try {
    await page.setContent('<p>audio</p>');
    const started = await page.evaluate(async () => {
      const context = new AudioContext();
      const source = context.createConstantSource();
      const gain = context.createGain();
      gain.gain.value = 0;
      source.connect(gain).connect(context.destination);
      source.start();
      const until = performance.now() + 10_000;
      while (context.currentTime < 0.25 && performance.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const ran = context.currentTime >= 0.25;
      await context.close();
      return ran;
    });
    if (!started) throw new Error('the browser cannot play audio here (no sound server?)');
  } finally {
    await page.close();
  }
}

const engines: [string, BrowserType, () => Promise<Browser>][] = [
  ['chromium', chromium, () => chromium.launch({ args: CHROMIUM_ARGS, proxy: DEAD_PROXY })],
  [
    'firefox',
    firefox,
    () => firefox.launch({ firefoxUserPrefs: FIREFOX_PREFS, proxy: DEAD_PROXY }),
  ],
];

describe.each(engines)('observer in %s', (engine, _type, launch) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launch();
    await warmUpAudio(browser);
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('detects the AliExpress-style silent audio graph', async () => {
    const { findings, page } = await observe(browser, 'silent-audio', { waitMs: 1800 });
    const hidden = byId(findings, 'audio.hidden-context');
    expect(hidden, JSON.stringify(findings, null, 2)).toBeDefined();
    expect(hidden?.severity).toBe('high');
    expect(hidden?.facts.chain).toEqual([
      'OscillatorNode(sawtooth, 440 Hz)',
      'AnalyserNode(fftSize 2048)',
      'ScriptProcessorNode(bufferSize 4096)',
      'GainNode(gain 0)',
      'AudioDestinationNode',
    ]);
    expect(hidden?.facts.contextClosed).toBe(false);
    expect(hidden?.facts.processHandler).toBe(true);
    expect(hidden?.scripts[0]?.url).toBe('https://shop.example/silent-audio.js');
    const audio = page.silentAudio as { bins: number } | undefined;
    if (audio && audio.bins > 0) {
      expect(hidden?.facts.readback).toEqual(['getFloatFrequencyData']);
      expect(hidden?.confidence).toBe('high');
    } else {
      console.warn(`${engine}: audioprocess did not fire; readback not observed`);
    }
  });

  // Review finding extension-docs-r2-1: gain zeroed with setValueAtTime() after connecting.
  it('detects a silent graph whose gain is zeroed through automation', async () => {
    const { events, findings } = await observe(browser, 'audio-automation', { waitMs: 1800 });
    const hidden = byId(findings, 'audio.hidden-context');
    expect(hidden, JSON.stringify(findings, null, 2)).toBeDefined();
    expect(hidden?.facts.chain).toContain('GainNode(gain 0)');
    // Open when the graph was connected, closed when it was read.
    expect(gainsIn(events, 'connect-destination')[0]?.gain).toBe(1);
    expect(gainsIn(events, 'hidden')).toMatchObject([{ gain: 0 }]);
  });

  // Review finding extension-docs-4: short sounds.
  it('does not report short sounds', async () => {
    const { events, findings, shown } = await observe(browser, 'audio-sounds', { waitMs: 1800 });
    expect(byId(findings, 'audio.hidden-context'), JSON.stringify(findings)).toBeUndefined();
    expect(shownIds(shown)).not.toContain('audio.hidden-context');
    expect(gainsIn(events, 'connect-destination')).toHaveLength(3);
  });

  // Main session decision on the microphone pattern: a recorder mutes its processor with a zero
  // gain, which is not a hidden audio context.
  it('does not report a recording graph', async () => {
    const { events, findings, shown } = await observe(browser, 'audio-recorder', { waitMs: 1800 });
    const types = events
      .filter((e) => e.kind === 'audio.graph')
      .flatMap((e) => ((e.data as Partial<AudioGraphData>).nodes ?? []).map((n) => n.type));
    expect(types).toContain('MediaStreamAudioSourceNode');
    expect(events.some((e) => e.kind === 'audio.handler')).toBe(true);
    expect(events.some((e) => e.kind === 'audio.readback')).toBe(true);
    expect(findings.filter((f) => f.technique === 'audio')).toEqual([]);
    expect(shownIds(shown, (f) => f.technique === 'audio')).toEqual([]);
  });

  // Review finding radar-r5-1: what a graph carried counts after its source is disconnected.
  it('reports a silent graph whose oscillator was disconnected after the readback', async () => {
    const { events, findings } = await observe(browser, 'audio-disconnected', { waitMs: 1800 });
    if (!events.some((e) => e.kind === 'audio.readback')) {
      console.warn(`${engine}: audioprocess did not fire; readback not observed`);
      return;
    }
    const hidden = byId(findings, 'audio.hidden-context');
    expect(hidden?.confidence, JSON.stringify(findings)).toBe('high');
    expect(hidden?.facts.chain).toContain('OscillatorNode(sawtooth, 440 Hz)');
  });

  // Review finding extension-docs-r6-2: the browser collects the nodes before or after the observer
  // says that the context stayed silent.
  it.each([500, 2500])(
    'keeps the finding once the browser collected the nodes (%i ms)',
    async (ms) => {
      // Collecting garbage takes a DevTools session.
      if (engine !== 'chromium') return;
      const { findings } = await observe(browser, 'audio-disconnected', {
        collectAfterMs: ms,
        waitMs: 1500,
      });
      const hidden = byId(findings, 'audio.hidden-context');
      expect(hidden?.confidence, JSON.stringify(findings)).toBe('high');
    },
  );

  // Review findings extension-docs-r7-1 and -r7-2.
  it('withdraws the finding of a context that is heard later', async () => {
    const before = await observe(browser, 'audio-heard-later', { waitMs: 1500 });
    const hidden = byId(before.findings, 'audio.hidden-context');
    expect(hidden?.facts.contexts, JSON.stringify(before.findings)).toBe(3);
    const after = await observe(browser, 'audio-heard-later', { waitMs: 4800 });
    const heard = after.events.filter((e) => e.kind === 'audio.output' && e.data.audible === true);
    expect(heard).toHaveLength(3);
    expect(byId(after.findings, 'audio.hidden-context')).toBeUndefined();
    // The finding was shown before the sounds withdrew it: what the tests that expect no finding
    // rely on to see one that comes and goes.
    expect(shownIds(after.shown)).toContain('audio.hidden-context');
  });

  // Review finding extension-docs-r8-1.
  it('reports a graph read once, whose context is stopped at once', async () => {
    const { events, findings } = await observe(browser, 'audio-one-shot', { waitMs: 1800 });
    if (events.filter((e) => e.kind === 'audio.readback').length < 2) {
      console.warn(`${engine}: audioprocess did not fire; readback not observed`);
      return;
    }
    const hidden = byId(findings, 'audio.hidden-context');
    expect([hidden?.confidence, hidden?.facts.contexts], JSON.stringify(events)).toEqual([
      'high',
      2,
    ]);
  });

  // Review finding extension-docs-r8-2.
  it('does not report short beeps that a meter reads', async () => {
    const { events, findings, shown } = await observe(browser, 'audio-beeps', { waitMs: 2800 });
    expect(events.some((e) => e.kind === 'audio.readback')).toBe(true);
    expect(byId(findings, 'audio.hidden-context'), JSON.stringify(events)).toBeUndefined();
    expect(shownIds(shown)).not.toContain('audio.hidden-context');
  });

  // Review finding extension-docs-r8-4.
  it('reports an oscillator connected after the handler that reads it', async () => {
    const { findings } = await observe(browser, 'audio-output-first', { waitMs: 800 });
    expect(findings.map((f) => f.id)).toEqual(['audio.oscillator-readback']);
  });

  // Review finding extension-docs-r9-1.
  it('does not report short clicks that the user mutes', async () => {
    const { events, findings, shown } = await observe(browser, 'audio-clicks', { waitMs: 3200 });
    expect(events.some((e) => e.kind === 'audio.readback')).toBe(true);
    expect(byId(findings, 'audio.hidden-context'), JSON.stringify(events)).toBeUndefined();
    expect(shownIds(shown)).not.toContain('audio.hidden-context');
  });

  // Review findings extension-docs-r9-2 and -r9-3.
  it('reports an oscillator that goes before the read, or comes after a buffer', async () => {
    for (const name of ['audio-gone-first', 'audio-buffer-first']) {
      const { findings } = await observe(browser, name, { waitMs: 800 });
      expect(
        findings.map((f) => f.id),
        name,
      ).toEqual(['audio.oscillator-readback']);
    }
  });

  it('does not report a context that is only kept alive', async () => {
    const collectAfterMs = engine === 'chromium' ? 1500 : undefined;
    const { findings, shown } = await observe(browser, 'audio-keepalive', {
      ...(collectAfterMs === undefined ? {} : { collectAfterMs }),
      waitMs: 1800,
    });
    expect(findings.filter((f) => f.technique === 'audio')).toEqual([]);
    expect(shownIds(shown, (f) => f.technique === 'audio')).toEqual([]);
  });

  // Review finding extension-docs-r6-1.
  it('reports a silent graph that goes on after its zero gain', async () => {
    const { findings } = await observe(browser, 'audio-muted-early', { waitMs: 1800 });
    const hidden = byId(findings, 'audio.hidden-context');
    expect(hidden, JSON.stringify(findings)).toBeDefined();
    expect(hidden?.facts.chain).toEqual([
      'OscillatorNode(sawtooth, 440 Hz)',
      'AnalyserNode(fftSize 2048)',
      'GainNode(gain 0)',
      'ScriptProcessorNode(bufferSize 4096)',
      'AudioDestinationNode',
    ]);
  });

  it('does not report a recorder that is paused or waits for the microphone', async () => {
    const { events, findings, shown } = await observe(browser, 'audio-recorder-idle', {
      waitMs: 1800,
    });
    expect(events.filter((e) => e.kind === 'audio.graph').length).toBeGreaterThan(3);
    expect(findings.filter((f) => f.technique === 'audio')).toEqual([]);
    expect(shownIds(shown, (f) => f.technique === 'audio')).toEqual([]);
  });

  // Review finding radar-r5-3: Playwright's binding serializes its calls in the page.
  it('reports a page that defines Array.prototype.toJSON', async () => {
    const { findings } = await observe(browser, 'array-tojson', { waitMs: 800 });
    expect(findings.map((f) => f.id)).toContain('canvas.readback');
  });

  // Review finding extension-docs-4, third round: an envelope that drives the gain through its
  // parameter (Tone.js) leaves every value the page writes to the gain at 0.
  it('does not take a gain driven through its parameter for a silent one', async () => {
    const { events, findings, shown } = await observe(browser, 'audio-envelope', { waitMs: 1800 });
    const gains = events
      .filter((e) => e.kind === 'audio.graph')
      .flatMap((e) => (e.data as Partial<AudioGraphData>).nodes ?? [])
      .filter((n) => n.type === 'GainNode');
    expect(gains.length).toBeGreaterThan(0);
    expect(gains.every((g) => g.gainModulated === true)).toBe(true);
    expect(byId(findings, 'audio.hidden-context')).toBeUndefined();
    expect(shownIds(shown)).not.toContain('audio.hidden-context');
  });

  it('detects canvas, WebGL, font, offline audio, WebRTC and upload behaviour', async () => {
    const { findings, page } = await observe(browser, 'fingerprint', { waitMs: 1500 });
    const ids = findings.map((f) => f.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'audio.offline-render',
        'canvas.readback',
        'fonts.probing',
        'webrtc.ice-probe',
        'server-side.upload',
      ]),
    );
    const fp = page.fingerprint as Record<string, unknown>;
    if (fp.renderer !== undefined) {
      expect(ids).toContain('webgl.parameters');
      expect(byId(findings, 'webgl.parameters')?.facts.params).toEqual(['UNMASKED_RENDERER_WEBGL']);
      expect(ids).toContain('webgl.readback');
    } else {
      console.warn(`${engine}: WebGL unavailable in this browser build`);
    }
    const canvas = byId(findings, 'canvas.readback');
    expect(canvas?.confidence).toBe('high');
    expect(canvas?.facts).toMatchObject({ textDrawn: true, detached: true, largest: '240×60' });
    expect(canvas?.scripts.map((s) => s.url)).toEqual(['https://cdn.tracker.example/fp.js']);
    const fonts = byId(findings, 'fonts.probing');
    expect(fonts?.facts.families).toBeGreaterThanOrEqual(40);
    const offline = byId(findings, 'audio.offline-render');
    expect(offline?.facts).toMatchObject({ compressor: true, length: 5000, sampleRate: 44100 });
    expect(byId(findings, 'webrtc.ice-probe')?.facts.stunServers).toEqual([
      'stun.tracker.example:3478',
    ]);
    expect(byId(findings, 'server-side.upload')?.facts.endpoints).toEqual([
      'https://collect.tracker.example/c',
    ]);
  });

  it('detects font probing through element measurements', async () => {
    // Firefox loads local fonts lazily: a first visit can measure fallback metrics. Warm up first.
    await observe(browser, 'dom-fonts', { instrument: false, waitMs: 500 });
    const plain = await observe(browser, 'dom-fonts', { instrument: false, waitMs: 500 });
    const { findings, page } = await observe(browser, 'dom-fonts', { waitMs: 500 });
    const fonts = byId(findings, 'fonts.probing');
    expect(fonts?.facts).toMatchObject({ families: 25, via: ['css'] });
    expect(fonts?.scripts.map((s) => s.url)).toEqual(['https://cdn.tracker.example/dom-fonts.js']);
    expect(page.domFonts).toEqual(plain.page.domFonts);
  });

  it('detects requests into the local network', async () => {
    const { findings, aborted } = await observe(browser, 'local-network');
    const local = byId(findings, 'local-network.request');
    expect(local?.facts.classes).toEqual(['loopback', 'private']);
    expect(local?.facts.targets).toEqual(['127.0.0.1:47613', '192.168.0.1', 'localhost:47613']);
    // Routing aborts what reaches it; the browsers block the mixed-content image themselves and
    // the dead proxy stops anything else (harness.ts).
    expect(aborted).toContain('http://127.0.0.1:47613/status');
    expect(aborted).toContain('ws://localhost:47613/');
  });

  // Review finding extension-docs-7: Chromium's legacy alias and servers set later.
  it('records the servers of peer connections made through either name', async () => {
    const { events, findings, page } = await observe(browser, 'webkit-rtc', { waitMs: 1000 });
    const rtc = page.webkitRtc as {
      alias: boolean | null;
      constructorKept: boolean;
      setConfiguration: true | string;
    };
    // Chromium keeps `webkitRTCPeerConnection === RTCPeerConnection`; Firefox has no alias.
    if (rtc.alias !== null) expect(rtc.alias).toBe(true);
    expect(rtc.constructorKept).toBe(true);
    const servers = events
      .filter((e) => e.kind === 'rtc.peer')
      .flatMap((e) => e.data.servers as string[]);
    expect(servers).toContain('stun:192.168.0.1:3478');
    if (rtc.setConfiguration === true) {
      expect(servers).toContain('stun:10.0.0.1:3478');
    } else {
      console.warn(`${engine}: setConfiguration rejected the new servers: ${rtc.setConfiguration}`);
    }
    expect(byId(findings, 'local-network.request')?.facts.targets).toEqual(
      expect.arrayContaining(['192.168.0.1:3478']),
    );
    expect(byId(findings, 'webrtc.ice-probe')?.facts.stunServers).toEqual(
      expect.arrayContaining(['192.168.0.1:3478']),
    );
  });

  it('records the workers, service workers and worklets a page starts', async () => {
    const { events } = await observe(browser, 'workers', { waitMs: 500 });
    const started = events
      .filter((e) => e.kind === 'worker.start')
      .map((e) => ({ api: e.api, data: e.data, script: e.script?.url }));
    const page = pageUrl('workers');
    const w = new URL('/w.js', page).href;
    expect(started).toEqual(
      expect.arrayContaining([
        { api: 'Worker', data: { type: 'dedicated', scheme: 'https', url: w }, script: page },
        { api: 'Worker', data: { type: 'dedicated', scheme: 'blob' }, script: page },
        {
          api: 'SharedWorker',
          data: { type: 'shared', scheme: 'https', url: w, module: true, name: '' },
          script: page,
        },
        {
          api: 'ServiceWorkerContainer.register',
          data: { type: 'service', scheme: 'https', url: w, scope: new URL('/', page).href },
          script: page,
        },
        {
          api: 'ServiceWorkerContainer.register',
          data: {
            type: 'service',
            scheme: 'https',
            url: w,
            scope: new URL('/elsewhere/', page).href,
          },
          script: page,
        },
        {
          api: 'Worklet.addModule',
          data: { type: 'worklet', scheme: 'https', url: w },
          script: page,
        },
      ]),
    );
    expect(started).toHaveLength(6);
  });

  // Review findings: names the browser turns into strings are told apart, a start whose options
  // cannot be read still counts, and a frame that repeats the page's starts adds nothing. That
  // frame may run its own copy of the observer, which records the starts again; the count reads
  // them once.
  it('counts each shared worker and service worker once across the frames of a page', async () => {
    const { events } = await observe(browser, 'workers-names', { waitMs: 500 });
    const starts = events.filter((e) => e.kind === 'worker.start');
    const shared = starts.filter((e) => e.api === 'SharedWorker');
    expect(shared.filter((e) => e.doc?.top).map((e) => (e.data as { name?: string }).name)).toEqual(
      ['', '1', '2', undefined],
    );
    expect(
      startedWorkers(
        starts.filter((e) => e.api === 'SharedWorker'),
        undefined,
      ),
    ).toBe(4);
    expect(startedWorkers(starts, undefined)).toBe(5);
  });

  // Review findings: a page cannot hide a start with a long name by breaking slice, and names
  // alike in their first 200 characters still count apart.
  it('records long shared worker names cut, and counts them apart', async () => {
    const { events } = await observe(browser, 'workers-long-name', { waitMs: 500 });
    const starts = events.filter((e) => e.kind === 'worker.start');
    expect(starts.map((e) => e.data)).toEqual([
      expect.objectContaining({ name: 'n'.repeat(200), nameCut: true }),
      expect.objectContaining({ name: 'n'.repeat(200), nameCut: true }),
    ]);
    expect(startedWorkers(starts, undefined)).toBe(2);
  });

  // Review finding: a page that replaces URL must not hide a start or change where it came from.
  it('records where a worker came from on a page that replaced URL', async () => {
    const { events } = await observe(browser, 'workers-url', { waitMs: 500 });
    expect(events.filter((e) => e.kind === 'worker.start').map((e) => e.data)).toEqual([
      {
        type: 'dedicated',
        scheme: 'https',
        url: new URL('/w.js?secret=1', pageUrl('workers-url')).href,
      },
    ]);
  });

  it('attributes code in blank and srcdoc frames to those frames', async () => {
    const cases: [string, string][] = [
      ['own-blank', 'about:blank'],
      ['own-srcdoc', 'about:srcdoc'],
    ];
    for (const [name, url] of cases) {
      const { findings } = await observe(browser, name, { waitMs: 500 });
      expect(
        byId(findings, 'canvas.readback')?.scripts.map((s) => s.url),
        name,
      ).toEqual([url]);
    }
  });

  it('reports nothing for everyday API use', async () => {
    const { findings, shown, page } = await observe(browser, 'benign');
    expect(page.benign).toBe(true);
    expect(findings.filter((f) => f.confidence !== 'low')).toEqual([]);
    expect(shownIds(shown, (f) => f.confidence !== 'low')).toEqual([]);
  });

  it('does not change what the page computes', async () => {
    const plain = await observe(browser, 'fingerprint', { instrument: false });
    const observed = await observe(browser, 'fingerprint');
    const pick = (o: Observation) => {
      const fp = o.page.fingerprint as Record<string, unknown>;
      return {
        canvas: fp.canvas,
        renderer: fp.renderer,
        extensions: fp.extensions,
        pixels: fp.pixels,
        fonts: fp.fonts,
        audio: fp.audio,
      };
    };
    expect(pick(observed)).toEqual(pick(plain));
  });
});
