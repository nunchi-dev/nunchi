import { describe, expect, it } from 'vitest';
import { analyze } from '../../src/core/analyze.ts';
import type { PageEvent } from '../../src/core/events.ts';
import { observedTechniques } from '../../src/core/findings.ts';
import { DOC, event, node, PAGE, silentGraph, TRACKER } from './builders.ts';

const run = (events: PageEvent[], pageUrl = PAGE) => analyze({ pageUrl, events });
const ids = (events: PageEvent[], pageUrl = PAGE) => run(events, pageUrl).map((f) => f.id);

describe('audio.hidden-context', () => {
  const aliEvents = () => [
    event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
    event('audio.handler', { ctx: 1, node: 4 }, { api: 'ScriptProcessorNode.onaudioprocess' }),
    event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData' }),
    event('audio.graph', silentGraph('timer'), { t: 30_100, script: null }),
  ];

  it('detects the silent graph and reports it as never closed', () => {
    const [finding] = run(aliEvents());
    expect(finding).toMatchObject({
      id: 'audio.hidden-context',
      technique: 'audio',
      severity: 'high',
      confidence: 'high',
      facts: {
        chain: [
          'OscillatorNode(sawtooth, 440 Hz)',
          'AnalyserNode(fftSize 2048)',
          'ScriptProcessorNode(bufferSize 4096)',
          'GainNode(gain 0)',
          'AudioDestinationNode',
        ],
        readback: ['getFloatFrequencyData'],
        processHandler: true,
        contextClosed: false,
        state: 'running',
        runningForMs: 30_000,
        contexts: 1,
      },
      relatedSignals: ['audio.live.fft', 'audio.live.props'],
    });
    expect(finding?.scripts).toEqual([
      { url: TRACKER, line: 1, col: expect.any(Number), inline: false, calls: 3 },
    ]);
  });

  it('notes when the context is closed', () => {
    const events = [
      event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
      event('audio.close', { ctx: 1 }, { t: 600 }),
      event('audio.graph', silentGraph('close'), { t: 600 }),
    ];
    expect(run(events)[0]?.facts).toMatchObject({ contextClosed: true, closedAfterMs: 500 });
    expect(run(events)[0]?.confidence).toBe('medium');
  });

  it('counts the contexts that match (AliExpress used two)', () => {
    const second = [
      event('audio.graph', { ...silentGraph('connect-destination'), ctx: 7 }, { t: 200 }),
      event('audio.graph', { ...silentGraph('timer'), ctx: 7 }, { t: 1200 }),
    ];
    expect(run([...aliEvents(), ...second])[0]?.facts.contexts).toBe(2);
  });

  // Review finding extension-docs-4: a sound that starts at gain 0 and ramps up.
  it('does not report a graph that is silent only at the moment it is connected', () => {
    expect(ids([event('audio.graph', silentGraph('connect-destination'), { t: 100 })])).toEqual([]);
    const ramp = [
      event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
      event('audio.graph', silentGraph('timer', 'running', 0.3), { t: 1100, script: null }),
      event('audio.graph', silentGraph('timer', 'running', 0.3), { t: 5100, script: null }),
    ];
    expect(ids(ramp)).toEqual([]);
  });

  it('does not report a graph that was audible at any settled snapshot', () => {
    // A fade-out: the gain read 0.3 when connected and the page then ramped it down.
    const fadeOut = [
      event('audio.graph', silentGraph('connect-destination', 'running', 0.3, 0.3), { t: 100 }),
      event('audio.graph', silentGraph('timer', 'running', 0, 0.3), { t: 1100, script: null }),
    ];
    expect(ids(fadeOut)).toEqual([]);
    const shortBeep = [
      event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
      event('audio.close', { ctx: 1 }, { t: 400 }),
      event('audio.graph', silentGraph('close', 'running', 0.3), { t: 400 }),
    ];
    expect(ids(shortBeep)).toEqual([]);
  });

  // Review finding extension-docs-4 (second round): a ding that rises and falls between snapshots.
  it('does not report a sound that was audible only between snapshots', () => {
    const ding = [
      event('audio.graph', silentGraph('connect-destination', 'running', 0, 0), { t: 100 }),
      event('audio.graph', silentGraph('timer', 'running', 0, 0.3), { t: 1100, script: null }),
      event('audio.graph', silentGraph('timer', 'running', 0, 0.3), { t: 5100, script: null }),
      event('audio.graph', silentGraph('timer', 'running', 0, 0.3), { t: 30_100, script: null }),
    ];
    expect(ids(ding)).toEqual([]);
  });

  // Review finding extension-docs-r2-1: the gain getter follows the audio thread, so right after
  // setValueAtTime(0, currentTime) the connect-time and handler snapshots still read 1.
  it('reports a graph zeroed by automation although unsettled snapshots read the old gain', () => {
    const events = [
      event('audio.graph', silentGraph('connect-destination', 'running', 1, 0), { t: 100 }),
      event('audio.graph', silentGraph('handler', 'running', 1, 0), { t: 110 }),
      event('audio.handler', { ctx: 1, node: 4 }, { api: 'ScriptProcessorNode.onaudioprocess' }),
      event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData' }),
      event('audio.graph', silentGraph('readback', 'running', 0, 0), { t: 200 }),
      event('audio.graph', silentGraph('timer', 'running', 0, 0), { t: 1100, script: null }),
      event('audio.graph', silentGraph('timer', 'running', 0, 0), { t: 5100, script: null }),
      event('audio.graph', silentGraph('timer', 'running', 0, 0), { t: 30_100, script: null }),
    ];
    expect(run(events).map((f) => `${f.id}/${f.confidence}`)).toEqual([
      'audio.hidden-context/high',
    ]);
  });

  it('does not report a context that never ran', () => {
    // Held by the autoplay policy: the graph is silent because nothing plays.
    const held = [
      event('audio.graph', silentGraph('connect-destination', 'suspended'), { t: 100 }),
      event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData' }),
      event('audio.graph', silentGraph('timer', 'suspended'), { t: 1100, script: null }),
      event('audio.graph', silentGraph('timer', 'suspended'), { t: 30_100, script: null }),
    ];
    expect(ids(held)).toEqual(['audio.oscillator-readback']);
    // Once the user lets it run, the follow-up taken then decides.
    const resumed = [
      ...held,
      event('audio.graph', silentGraph('timer'), { t: 41_000, script: null }),
    ];
    expect(ids(resumed)).toEqual(['audio.hidden-context']);
  });

  it('gives a bare source behind a zero gain low confidence', () => {
    const bare = (reason: string) => ({
      ...silentGraph(reason),
      ctx: 2,
      nodes: [
        node(12, 'OscillatorNode', { oscillatorType: 'sine', frequency: 440 }),
        node(15, 'GainNode', { gain: 0 }),
        node(16, 'AudioDestinationNode'),
      ],
      edges: [
        [12, 15],
        [15, 16],
      ],
      destination: 16,
    });
    const events = [
      event('audio.graph', bare('connect-destination'), { t: 100 }),
      event('audio.graph', bare('timer'), { t: 1100, script: null }),
    ];
    const findings = run(events);
    expect(findings.map((f) => `${f.id}/${f.confidence}`)).toEqual(['audio.hidden-context/low']);
    expect(observedTechniques(findings)).toEqual([]);
    // Next to a context that analyses its signal, the finding takes that context's confidence
    // and facts.
    const [both] = run([...events, ...aliEvents()]);
    expect(both).toMatchObject({
      confidence: 'high',
      facts: { contexts: 2, processHandler: true },
    });
    expect(both?.facts.chain).toHaveLength(5);
  });

  // Main session decision on the microphone pattern: a fingerprint needs a signal the page made.
  it('does not report a graph whose only sources are live or media input', () => {
    for (const source of [
      'MediaStreamAudioSourceNode',
      'MediaStreamTrackAudioSourceNode',
      'MediaElementAudioSourceNode',
    ]) {
      // A recorder: input → processor with a handler → Gain(0) → destination, and a level meter.
      const recording = (reason: string) => ({
        ...silentGraph(reason),
        ctx: 3,
        nodes: [
          node(20, source),
          node(24, 'AnalyserNode', { fftSize: 256 }),
          node(21, 'ScriptProcessorNode', { bufferSize: 4096 }),
          node(22, 'GainNode', { gain: 0 }),
          node(23, 'AudioDestinationNode'),
        ],
        edges: [
          [20, 24],
          [24, 21],
          [21, 22],
          [22, 23],
        ],
        destination: 23,
      });
      const events = [
        event('audio.graph', recording('connect-destination'), { t: 100 }),
        event('audio.handler', { ctx: 3, node: 21 }, { api: 'ScriptProcessorNode.onaudioprocess' }),
        event('audio.readback', { ctx: 3, node: 24 }, { api: 'AnalyserNode.getByteFrequencyData' }),
        event('audio.graph', recording('timer'), { t: 1100, script: null }),
        event('audio.graph', recording('timer'), { t: 30_100, script: null }),
      ];
      expect(ids(events), source).toEqual([]);
    }
  });

  it('judges a graph with both input and a signal the page made by the latter alone', () => {
    // The recorder of the previous test, and an oscillator behind its own zero gain.
    const mixed = (reason: string, inputGain: number) => ({
      ...silentGraph(reason),
      ctx: 4,
      nodes: [
        node(30, 'MediaStreamAudioSourceNode'),
        node(31, 'ScriptProcessorNode', { bufferSize: 4096 }),
        node(32, 'GainNode', { gain: inputGain }),
        node(33, 'OscillatorNode', { oscillatorType: 'triangle', frequency: 10000 }),
        node(34, 'GainNode', { gain: 0 }),
        node(35, 'AudioDestinationNode'),
      ],
      edges: [
        [30, 31],
        [31, 32],
        [32, 35],
        [33, 34],
        [34, 35],
      ],
      destination: 35,
    });
    for (const inputGain of [0, 1]) {
      const findings = run([
        event('audio.graph', mixed('connect-destination', inputGain), { t: 100 }),
        event('audio.handler', { ctx: 4, node: 31 }, { api: 'ScriptProcessorNode.onaudioprocess' }),
        event('audio.graph', mixed('timer', inputGain), { t: 1100, script: null }),
      ]);
      // The handler is on the input's part, and an audible input (monitoring) does not make the
      // oscillator audible.
      expect(
        findings.map((f) => `${f.id}/${f.confidence}`),
        `${inputGain}`,
      ).toEqual(['audio.hidden-context/low']);
      expect(findings[0]?.facts).toMatchObject({ processHandler: false });
      expect(findings[0]?.facts.chain).toEqual([
        'OscillatorNode(triangle, 10000 Hz)',
        'GainNode(gain 0)',
        'AudioDestinationNode',
      ]);
    }
  });

  // Review finding extension-docs-4, third round: an envelope connected to `gain.gain` (Tone.js)
  // leaves the gain's own value at 0 while the sound plays.
  it('does not take a gain driven through its parameter for silent', () => {
    const modulated = (reason: string) => {
      const graph = silentGraph(reason, 'running', 0, 0);
      const nodes = graph.nodes as ReturnType<typeof node>[];
      return {
        ...graph,
        nodes: nodes.map((n) => (n.type === 'GainNode' ? { ...n, gainModulated: true } : n)),
      };
    };
    const found = ids([
      event('audio.graph', modulated('connect-destination'), { t: 100 }),
      event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData' }),
      event('audio.graph', modulated('timer'), { t: 1100, script: null }),
      event('audio.graph', modulated('timer'), { t: 30_100, script: null }),
    ]);
    expect(found).not.toContain('audio.hidden-context');
  });

  // Review finding radar-r5-1: the settled snapshots no longer show the oscillator.
  it('reports a silent graph whose oscillator was disconnected once it was read', () => {
    const left = (reason: string) => {
      const graph = silentGraph(reason);
      const nodes = graph.nodes as ReturnType<typeof node>[];
      return {
        ...graph,
        // The browser may have collected the oscillator by then.
        nodes: nodes.filter((n) => n.type !== 'OscillatorNode'),
        edges: (graph.edges as [number, number][]).filter(([from]) => from !== 2),
      };
    };
    const [found, ...others] = run([
      event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
      event('audio.handler', { ctx: 1, node: 4 }, { api: 'ScriptProcessorNode.onaudioprocess' }),
      event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData' }),
      event('audio.graph', silentGraph('readback'), { t: 200 }),
      event('audio.graph', left('timer'), { t: 1100, script: null }),
      event('audio.graph', left('timer'), { t: 30_100, script: null }),
    ]);
    expect(others).toEqual([]);
    expect(found).toMatchObject({
      id: 'audio.hidden-context',
      confidence: 'high',
      facts: { readback: ['getFloatFrequencyData'], processHandler: true },
    });
    expect(found?.facts.chain).toEqual([
      'OscillatorNode(sawtooth, 440 Hz)',
      'AnalyserNode(fftSize 2048)',
      'ScriptProcessorNode(bufferSize 4096)',
      'GainNode(gain 0)',
      'AudioDestinationNode',
    ]);
  });

  // Review finding extension-docs-r6-1: what comes after a gain that was always zero got silence.
  it('reports a silent graph with nodes after the muted gain', () => {
    const behind = (type: string, extra = {}) => ({
      ...silentGraph('timer'),
      nodes: [...(silentGraph('timer').nodes as ReturnType<typeof node>[]), node(7, type, extra)],
      edges: [
        [2, 3],
        [3, 4],
        [4, 5],
        [5, 7],
        [7, 6],
      ],
    });
    for (const [type, extra] of [
      ['ScriptProcessorNode', { bufferSize: 4096 }],
      ['DynamicsCompressorNode', {}],
      ['GainNode', { gain: 1 }],
      ['GainNode', { gain: 1, gainMax: 1 }],
    ] as const) {
      const found = run([
        event('audio.graph', { ...behind(type, extra), reason: 'connect-destination' }, { t: 100 }),
        event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData' }),
        event('audio.graph', behind(type, extra), { t: 1100, script: null }),
      ]);
      expect(
        found.map((f) => `${f.id}/${f.confidence}`),
        type,
      ).toEqual(['audio.hidden-context/high']);
    }
  });

  // Review finding extension-docs-r6-2: the browser collects the nodes of a graph whose source is
  // gone, and the connections between them stay in the snapshots.
  it('keeps a finding whose nodes the browser collected later', () => {
    const left = (ids: number[]) => ({
      ...silentGraph('timer'),
      nodes: (silentGraph('timer').nodes as ReturnType<typeof node>[]).filter((n) =>
        ids.includes(n.id),
      ),
      edges: [
        [3, 4],
        [4, 5],
        [5, 6],
      ],
    });
    for (const ids of [[6], [3, 6], [4, 6], [3, 4, 6], [5, 6]]) {
      const [found, ...others] = run([
        event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
        event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData' }),
        event('audio.graph', silentGraph('timer'), { t: 1100, script: null }),
        event('audio.graph', left(ids), { t: 30_100, script: null }),
      ]);
      expect(others).toEqual([]);
      expect([found?.id, found?.confidence], `${ids}`).toEqual(['audio.hidden-context', 'high']);
      expect(found?.facts.chain).toHaveLength(5);
    }
    // A path the page opened later still withdraws it, also when its nodes were collected.
    for (const nodes of [[6], [5, 6]]) {
      const opened = { ...left(nodes), edges: [[3, 6]] };
      expect(
        ids([
          event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
          event('audio.graph', silentGraph('timer'), { t: 1100, script: null }),
          event('audio.graph', opened, { t: 30_100, script: null }),
        ]),
      ).toEqual([]);
    }
  });

  it('does not report a sound that ended before its output was muted', () => {
    // Oscillator → master gain 1 → destination; the sound ends, and later the page mutes.
    const game = (reason: string, gain: number, playing: boolean) => ({
      ...silentGraph(reason),
      ctx: 5,
      nodes: [
        ...(playing ? [node(40, 'OscillatorNode')] : []),
        node(41, 'GainNode', { gain, gainMax: 1 }),
        node(42, 'AudioDestinationNode'),
      ],
      edges: [...(playing ? [[40, 41]] : []), [41, 42]],
      destination: 42,
    });
    expect(
      ids([
        event('audio.graph', game('connect-destination', 1, true), { t: 100 }),
        event('audio.graph', game('timer', 0, false), { t: 1100, script: null }),
        event('audio.graph', game('timer', 0, false), { t: 5100, script: null }),
      ]),
    ).toEqual([]);
  });

  it('does not report a recorder that is paused or waits for the microphone', () => {
    const recording = (reason: string, connected: boolean) => ({
      ...silentGraph(reason),
      ctx: 6,
      nodes: [
        ...(connected ? [node(50, 'MediaStreamAudioSourceNode')] : []),
        node(51, 'ScriptProcessorNode', { bufferSize: 4096 }),
        node(52, 'GainNode', { gain: 0 }),
        node(53, 'AudioDestinationNode'),
      ],
      edges: [...(connected ? [[50, 51]] : []), [51, 52], [52, 53]],
      destination: 53,
    });
    for (const before of [true, false]) {
      const events = [
        event('audio.graph', recording('connect-destination', before), { t: 100 }),
        event('audio.handler', { ctx: 6, node: 51 }, { api: 'ScriptProcessorNode.onaudioprocess' }),
        event('audio.graph', recording('timer', false), { t: 5100, script: null }),
        event('audio.graph', recording('timer', false), { t: 30_100, script: null }),
      ];
      expect(ids(events), before ? 'paused' : 'waiting').toEqual([]);
    }
  });

  it('measures the running time from settled silent snapshots', () => {
    const events = [
      event('audio.graph', silentGraph('connect-destination'), { t: 100 }),
      event('audio.graph', silentGraph('timer'), { t: 1100, script: null }),
      event('audio.graph', silentGraph('timer'), { t: 5100, script: null }),
    ];
    expect(run(events)[0]?.facts).toMatchObject({ state: 'running', runningForMs: 5000 });
  });

  it('does not report audible output', () => {
    expect(ids([event('audio.graph', silentGraph('connect-destination', 'running', 0.5))])).toEqual(
      [],
    );
  });

  it('does not report a silent graph without any source', () => {
    const data = silentGraph('connect-destination');
    data.nodes = [node(5, 'GainNode', { gain: 0 }), node(6, 'AudioDestinationNode')];
    data.edges = [[5, 6]];
    expect(ids([event('audio.graph', data)])).toEqual([]);
  });

  it('reports audible paths alongside a silent one as not hidden', () => {
    const data = silentGraph('connect-destination');
    data.edges = [...(data.edges as number[][]), [2, 6]];
    expect(ids([event('audio.graph', data)])).toEqual([]);
  });

  it('separates contexts of different documents', () => {
    const iframe = { id: 'doc-2', url: 'https://ads.example/frame', top: false };
    const events = [
      event('audio.graph', silentGraph('connect-destination'), { doc: DOC }),
      event('audio.graph', silentGraph('timer'), { doc: DOC, script: null }),
      event('audio.close', { ctx: 1 }, { doc: iframe }),
    ];
    expect(run(events)[0]?.facts.contextClosed).toBe(false);
  });
});

describe('audio.oscillator-readback and audio.offline-render', () => {
  it('reports an analysed oscillator that is not routed to the output', () => {
    const graph = {
      ctx: 3,
      offline: false,
      state: 'running',
      sampleRate: 48000,
      reason: 'readback',
      nodes: [node(1, 'OscillatorNode', { oscillatorType: 'triangle' }), node(2, 'AnalyserNode')],
      edges: [[1, 2]],
    };
    const findings = run([
      event('audio.graph', graph),
      event('audio.readback', { ctx: 3, node: 2 }, { api: 'AnalyserNode.getByteFrequencyData' }),
    ]);
    expect(findings.map((f) => f.id)).toEqual(['audio.oscillator-readback']);
    expect(findings[0]?.facts.chain).toEqual(['OscillatorNode(triangle)', 'AnalyserNode']);
  });

  it('reports the classic offline compressor render', () => {
    const graph = {
      ctx: 9,
      offline: true,
      state: 'suspended',
      sampleRate: 44100,
      reason: 'render',
      nodes: [
        node(1, 'OscillatorNode', { oscillatorType: 'triangle', frequency: 10000 }),
        node(2, 'DynamicsCompressorNode', {
          compressor: { threshold: -50, knee: 40, ratio: 12, attack: 0, release: 0.25 },
        }),
        node(3, 'AudioDestinationNode'),
      ],
      edges: [
        [1, 2],
        [2, 3],
      ],
      destination: 3,
    };
    const [finding] = run([
      event('audio.graph', graph),
      event('audio.render', { ctx: 9, length: 5000, sampleRate: 44100 }),
    ]);
    expect(finding).toMatchObject({
      id: 'audio.offline-render',
      confidence: 'high',
      facts: {
        compressor: true,
        length: 5000,
        sampleRate: 44100,
        chain: [
          'OscillatorNode(triangle, 10000 Hz)',
          'DynamicsCompressorNode(threshold -50, knee 40, ratio 12, attack 0, release 0.25)',
          'AudioDestinationNode',
        ],
      },
    });
  });

  it('does not report offline rendering of recorded audio', () => {
    const graph = {
      ctx: 9,
      offline: true,
      reason: 'render',
      nodes: [node(1, 'AudioBufferSourceNode'), node(3, 'AudioDestinationNode')],
      edges: [[1, 3]],
      destination: 3,
    };
    expect(
      ids([
        event('audio.graph', graph),
        event('audio.render', { ctx: 9, length: 44100, sampleRate: 44100 }),
      ]),
    ).toEqual([]);
  });
});

describe('canvas and WebGL readbacks', () => {
  const readback = (data: Record<string, unknown>) =>
    event('canvas.readback', {
      canvas: 1,
      method: 'toDataURL',
      context: '2d',
      width: 240,
      height: 60,
      text: true,
      connected: false,
      offscreen: false,
      ...data,
    });

  it('reports a text canvas read off-screen with high confidence', () => {
    const [finding] = run([
      readback({}),
      readback({ method: 'getImageData', regionWidth: 240, regionHeight: 60 }),
    ]);
    expect(finding).toMatchObject({
      id: 'canvas.readback',
      confidence: 'high',
      facts: {
        readbacks: 2,
        methods: ['getImageData', 'toDataURL'],
        canvases: 1,
        largest: '240×60',
        textDrawn: true,
        detached: true,
        ignored: 0,
      },
    });
  });

  it('ignores lossy exports and tiny reads (IMC 2025 test-canvas criteria)', () => {
    const findings = run([
      readback({ mime: 'image/jpeg' }),
      readback({ method: 'getImageData', regionWidth: 1, regionHeight: 1 }),
      readback({ width: 8, height: 8 }),
    ]);
    expect(findings).toEqual([]);
  });

  it('lowers confidence for visible canvases without text', () => {
    expect(run([readback({ text: false, connected: true })])[0]?.confidence).toBe('low');
    expect(run([readback({ text: true, connected: true })])[0]?.confidence).toBe('medium');
  });

  it('routes WebGL canvases to webgl.readback', () => {
    const findings = run([
      readback({ context: 'webgl', method: 'readPixels', regionWidth: 64, regionHeight: 64 }),
    ]);
    expect(findings.map((f) => f.id)).toEqual(['webgl.readback']);
    expect(findings[0]?.confidence).toBe('high');
  });

  it('reports unmasked renderer reads and bulk enumeration', () => {
    const [finding] = run([
      event('webgl.extension', { name: 'WEBGL_debug_renderer_info' }),
      event('webgl.param', { param: 'UNMASKED_RENDERER_WEBGL' }),
    ]);
    expect(finding).toMatchObject({
      id: 'webgl.parameters',
      confidence: 'high',
      facts: { params: ['UNMASKED_RENDERER_WEBGL'], debugExtension: true },
    });
    const enumeration = Array.from({ length: 6 }, () => event('webgl.enumerate', {}));
    expect(run(enumeration)[0]?.confidence).toBe('medium');
    expect(run(enumeration.slice(0, 5))).toEqual([]);
  });
});

describe('fonts.probing', () => {
  const families = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      event('font.family', { via: 'canvas', family: `Font ${i}` }),
    );

  it('needs at least 20 distinct families', () => {
    expect(run(families(19))).toEqual([]);
    expect(run(families(20))[0]).toMatchObject({ confidence: 'medium', facts: { families: 20 } });
    expect(run(families(40))[0]?.confidence).toBe('high');
  });

  it('counts a family once across measurement methods', () => {
    const events = [...families(20), event('font.family', { via: 'css', family: 'font 0' })];
    expect(run(events)[0]?.facts).toMatchObject({ families: 20, via: ['canvas', 'css'] });
  });

  it('reports a request for the local font list on its own', () => {
    expect(run([event('font.local-access', {})])[0]).toMatchObject({
      id: 'fonts.probing',
      confidence: 'high',
      facts: { localFontAccess: true },
    });
  });
});

describe('webrtc.ice-probe', () => {
  it('reports gathering without media and names the STUN server', () => {
    const [finding] = run([
      event('rtc.peer', {
        pc: 1,
        servers: ['stun:stun.tracker.example:3478', 'turn:relay.example'],
      }),
      event('rtc.gather', { pc: 1 }, { api: 'RTCPeerConnection.setLocalDescription' }),
      event('rtc.read', {}, { api: 'RTCIceCandidate.candidate' }),
    ]);
    expect(finding).toMatchObject({
      id: 'webrtc.ice-probe',
      confidence: 'high',
      facts: {
        peerConnections: 1,
        stunServers: ['stun.tracker.example:3478'],
        turnServers: ['relay.example'],
        candidateRead: true,
        sdpRead: false,
      },
    });
  });

  it('does not report calls that send media', () => {
    expect(
      ids([
        event('rtc.peer', { pc: 1, servers: [] }),
        event('rtc.media', { pc: 1 }),
        event('rtc.gather', { pc: 1 }),
      ]),
    ).toEqual([]);
  });

  // Review finding extension-docs-7: servers set after construction.
  it('includes servers set with setConfiguration, once each', () => {
    const findings = run([
      event(
        'rtc.peer',
        { pc: 1, servers: ['stun:192.168.0.1:3478'] },
        { api: 'RTCPeerConnection' },
      ),
      event(
        'rtc.peer',
        { pc: 1, servers: ['stun:192.168.0.1:3478', 'stun:stun.tracker.example:3478'] },
        { api: 'RTCPeerConnection.setConfiguration' },
      ),
      event('rtc.gather', { pc: 1 }, { api: 'RTCPeerConnection.createOffer' }),
    ]);
    expect(findings.find((f) => f.id === 'webrtc.ice-probe')?.facts).toMatchObject({
      peerConnections: 1,
      stunServers: ['192.168.0.1:3478', 'stun.tracker.example:3478'],
    });
    expect(findings.find((f) => f.id === 'local-network.request')?.facts).toMatchObject({
      targets: ['192.168.0.1:3478'],
      requests: 1,
    });
  });
});

describe('local-network.request', () => {
  const request = (url: string, api = 'fetch') =>
    event('net.request', { url, target: 'x' }, { api });

  it('reports loopback and private targets from a public page', () => {
    const [finding] = run([
      request('http://127.0.0.1:47613/status'),
      request('http://192.168.0.1/favicon.ico', 'HTMLImageElement.src'),
      request('https://shop.example/api'),
      event('rtc.peer', { pc: 1, servers: ['stun:127.0.0.1:12580'] }, { api: 'RTCPeerConnection' }),
    ]);
    expect(finding).toMatchObject({
      id: 'local-network.request',
      severity: 'high',
      facts: {
        targets: ['127.0.0.1:12580', '127.0.0.1:47613', '192.168.0.1'],
        classes: ['loopback', 'private'],
        apis: ['HTMLImageElement.src', 'RTCPeerConnection', 'fetch'],
        requests: 3,
      },
    });
  });

  it('does not report pages that are themselves local', () => {
    expect(ids([request('http://127.0.0.1:3000/api')], 'http://localhost:5173/')).toEqual([]);
  });
});

describe('server-side.upload', () => {
  it('reports uploads from a script after its fingerprinting calls', () => {
    const findings = run([
      event(
        'net.request',
        { url: 'https://collect.tracker.example/early', bodyBytes: 900 },
        { api: 'fetch' },
      ),
      event('webgl.param', { param: 'UNMASKED_RENDERER_WEBGL' }),
      event(
        'net.request',
        { url: 'https://collect.tracker.example/c', bodyBytes: 900 },
        { api: 'Navigator.sendBeacon' },
      ),
      event(
        'net.request',
        { url: 'https://cdn.tracker.example/pixel.gif' },
        { api: 'HTMLImageElement.src' },
      ),
      event(
        'net.request',
        { url: 'https://other.example/c', bodyBytes: 900 },
        { api: 'fetch', script: 'https://other.example/x.js' },
      ),
    ]);
    expect(findings.map((f) => f.id)).toEqual(['webgl.parameters', 'server-side.upload']);
    expect(findings[1]?.facts).toEqual({
      endpoints: ['https://collect.tracker.example/c'],
      apis: ['Navigator.sendBeacon'],
      requests: 1,
      maxBodyBytes: 900,
    });
  });
});

// Review findings radar-r7-3 and -r7-4: who is named for a finding is read from all it rests on.
describe('what a finding rests on', () => {
  const LATE = 'https://late.example/fp.js';
  const readback = (script: string, canvas: number) =>
    event(
      'canvas.readback',
      { canvas, method: 'toDataURL', width: 200, height: 40, text: true, connected: false },
      { api: 'HTMLCanvasElement.toDataURL', script },
    );

  it('is every event, not the ones shown', () => {
    const events = [
      ...Array.from({ length: 30 }, (_, i) => readback(TRACKER, i)),
      readback(LATE, 30),
      event(
        'net.request',
        { url: 'https://late.example/c', bodyBytes: 900 },
        { api: 'fetch', script: LATE },
      ),
    ];
    const [canvas, upload] = run(events);
    expect(canvas?.evidence).toHaveLength(25);
    expect(canvas?.events).toEqual(Array.from({ length: 31 }, (_, i) => i));
    expect(canvas?.basis).toEqual(canvas?.events);
    // A script whose calls all come after those shown made fingerprinting calls all the same; the
    // upload rests on them.
    expect(upload).toMatchObject({ id: 'server-side.upload', events: [31] });
    expect(upload?.basis).toEqual(Array.from({ length: 32 }, (_, i) => i));
  });

  it('gives the same finding alone', () => {
    const peer = (pc: number) => ({ pc, servers: ['stun:stun.example:3478'] });
    const events = [
      event('audio.graph', silentGraph('connect-destination')),
      event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData' }),
      event('audio.graph', silentGraph('timer'), { script: null }),
      readback(TRACKER, 1),
      event('webgl.param', { param: 'UNMASKED_RENDERER_WEBGL' }),
      ...Array.from({ length: 45 }, (_, i) =>
        event('font.family', { via: 'css', family: `f${i}` }),
      ),
      event('rtc.peer', peer(1)),
      event('rtc.gather', { pc: 1 }),
      // A call, which a later event clears: no part of the probe.
      event('rtc.peer', peer(2)),
      event('rtc.gather', { pc: 2 }),
      event('rtc.media', { pc: 2 }, { script: LATE }),
      event('net.request', { url: 'http://192.168.0.1/x' }, { api: 'fetch' }),
      event('net.request', { url: 'https://c.example/c', bodyBytes: 900 }, { api: 'fetch' }),
    ];
    const found = run(events);
    expect(found).toHaveLength(7);
    for (const finding of found) {
      const alone = run(finding.basis.map((index) => events[index] as PageEvent));
      const same = alone.find((f) => f.id === finding.id);
      expect([same?.id, same?.confidence, same?.count]).toEqual([
        finding.id,
        finding.confidence,
        finding.count,
      ]);
    }
    const probe = found.find((f) => f.id === 'webrtc.ice-probe');
    expect(probe?.events.map((i) => events[i]?.data.pc)).toEqual([1, 1]);
  });
});

describe('analyze', () => {
  it('orders findings by technique and lists observed techniques', () => {
    const findings = run([
      event('font.local-access', {}),
      event('audio.graph', silentGraph('connect-destination')),
      event('audio.graph', silentGraph('timer'), { script: null }),
    ]);
    expect(findings.map((f) => f.technique)).toEqual(['audio', 'fonts']);
    expect(observedTechniques(findings)).toEqual(['audio', 'fonts']);
  });

  it('survives malformed event data', () => {
    const garbage = [
      event('audio.graph', { ctx: 'x', nodes: 'no', edges: [[1]] }),
      event('canvas.readback', { canvas: null }),
      event('rtc.peer', { pc: 1, servers: [1, null, {}] }),
      event('net.request', { url: 42 }),
      event('font.family', { family: ['x'] }),
    ];
    expect(() => run(garbage)).not.toThrow();
    expect(run(garbage)).toEqual([]);
  });

  it('caps evidence but keeps the count', () => {
    const events = Array.from({ length: 60 }, (_, i) =>
      event('font.family', { via: 'css', family: `F${i}` }),
    );
    const [finding] = run(events);
    expect(finding?.evidence).toHaveLength(25);
    expect(finding?.count).toBe(60);
  });
});
