import { describe, expect, it } from 'vitest';
import { analyze } from '../../src/core/analyze.ts';
import type { PageEvent } from '../../src/core/events.ts';
import { observedTechniques } from '../../src/core/findings.ts';
import { audioOutput, event, hiddenAudio, node, PAGE, silentGraph, TRACKER } from './builders.ts';

const run = (events: PageEvent[], pageUrl = PAGE) => analyze({ pageUrl, events });
const ids = (events: PageEvent[], pageUrl = PAGE) => run(events, pageUrl).map((f) => f.id);

describe('audio.hidden-context', () => {
  /** A context that reads this graph, hidden or not, and is not heard. */
  const reading = (graph: Record<string, unknown>, node = 3) => [
    event('audio.graph', { ...graph, reason: 'connect-destination' }, { t: 100 }),
    event('audio.readback', { ctx: 1, node }, { api: 'AnalyserNode.getFloatFrequencyData' }),
    event('audio.graph', { ...graph, reason: 'hidden' }, { t: 100 }),
    audioOutput(false, 1100),
  ];

  it('detects the silent graph and reports it as never closed', () => {
    const [finding] = run(hiddenAudio());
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
        runningForMs: 1000,
        contexts: 1,
      },
      relatedSignals: ['audio.live.fft', 'audio.live.props'],
    });
    expect(finding?.scripts).toEqual([
      { url: TRACKER, line: 1, col: expect.any(Number), inline: false, calls: 4 },
    ]);
  });

  // Review finding radar-r10-1.
  it('says how long the context has run only when it still does', () => {
    for (const state of ['suspended', 'interrupted', 'closed']) {
      const events = [...hiddenAudio().slice(0, -1), audioOutput(false, 1100, 1, state)];
      const facts = run(events)[0]?.facts;
      expect(facts, state).toMatchObject({ contextClosed: false, state });
      expect(facts?.runningForMs, state).toBeUndefined();
    }
  });

  it('notes when the context is closed', () => {
    const events = [
      ...hiddenAudio().slice(0, -1),
      event('audio.close', { ctx: 1 }, { t: 600 }),
      audioOutput(false, 600, 1, 'closed'),
    ];
    expect(run(events)[0]?.facts).toMatchObject({
      contextClosed: true,
      state: 'closed',
      closedAfterMs: 500,
    });
  });

  it('counts the contexts that match (AliExpress used two)', () => {
    const second = hiddenAudio(200).map((e) => ({ ...e, data: { ...e.data, ctx: 7 } }));
    expect(run([...hiddenAudio(), ...second])[0]?.facts.contexts).toBe(2);
  });

  it('waits until the observer has seen the context stay silent', () => {
    expect(ids(hiddenAudio().slice(0, -1))).toEqual(['audio.oscillator-readback']);
  });

  // Review findings extension-docs-4, -r7-1 and -r7-2: a sound withdraws it, however short.
  it('withdraws the finding once the context is heard', () => {
    expect(ids([...hiddenAudio(), audioOutput(true, 9000)])).toEqual(['audio.oscillator-readback']);
    // Of that context only.
    expect(ids([...hiddenAudio(), audioOutput(true, 9000, 7)])).toEqual(['audio.hidden-context']);
  });

  // Review finding extension-docs-r6-2: nothing depends on the nodes the browser still holds.
  it('does not look at a graph after the page read it', () => {
    const late = { ...silentGraph('handler'), nodes: [node(6, 'AudioDestinationNode')] };
    const found = ids([...hiddenAudio(), event('audio.graph', late, { t: 30_100 })]);
    expect(found).toEqual(['audio.hidden-context']);
  });

  it('does not report a graph that is silent, or read, but not both', () => {
    expect(
      ids([event('audio.graph', silentGraph('connect-destination')), audioOutput(false, 1100)]),
    ).toEqual([]);
    expect(ids(reading(silentGraph('', 'running', 0.5)))).toEqual(['audio.oscillator-readback']);
    // An audible path beside the silent one.
    const beside = silentGraph('');
    beside.edges = [...beside.edges, [2, 6]];
    expect(ids(reading(beside))).toEqual(['audio.oscillator-readback']);
    // A source that plays by itself beside it.
    const generator = silentGraph('');
    generator.nodes = [...generator.nodes, node(8, 'AudioWorkletNode')];
    generator.edges = [...generator.edges, [8, 6]];
    expect(ids(reading(generator))).toEqual(['audio.oscillator-readback']);
  });

  it('does not report a silent graph without any source', () => {
    const data = silentGraph('');
    data.nodes = data.nodes.slice(1);
    data.edges = data.edges.slice(1);
    expect(ids(reading(data))).toEqual([]);
  });

  // Review finding extension-docs-4, third round: an envelope connected to `gain.gain` (Tone.js)
  // leaves the gain's own value at 0 while the sound plays.
  it('does not take a gain driven through its parameter for silent', () => {
    const modulated = silentGraph('');
    modulated.nodes = modulated.nodes.map((n) =>
      n.type === 'GainNode' ? { ...n, gainModulated: true } : n,
    );
    expect(ids(reading(modulated))).toEqual(['audio.oscillator-readback']);
  });

  // Review finding extension-docs-r6-1.
  it('reports a silent graph with nodes after the muted gain', () => {
    for (const [type, extra] of [
      ['ScriptProcessorNode', { bufferSize: 4096 }],
      ['DynamicsCompressorNode', {}],
      ['GainNode', { gain: 1 }],
    ] as const) {
      const graph = silentGraph('');
      graph.nodes = [...graph.nodes, node(7, type, extra)];
      graph.edges = [...graph.edges.slice(0, 3), [5, 7], [7, 6]];
      expect(ids(reading(graph)), type).toEqual(['audio.hidden-context']);
    }
  });

  it('separates contexts of different documents', () => {
    const iframe = { id: 'doc-2', url: 'https://ads.example/frame', top: false };
    const events = [
      ...hiddenAudio(),
      event('audio.close', { ctx: 1 }, { doc: iframe }),
      event('audio.output', { ctx: 1, audible: true }, { doc: iframe, script: null }),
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

  // Review finding extension-docs-r8-4: no other snapshot shows the oscillator.
  it('reports an oscillator connected after the handler was set', () => {
    const nodes = [node(4, 'ScriptProcessorNode'), node(6, 'AudioDestinationNode')];
    const before = { ...silentGraph('connect-destination'), nodes, edges: [[4, 6]] };
    const after = {
      ...before,
      reason: 'source',
      nodes: [...nodes, node(2, 'OscillatorNode')],
      edges: [
        [4, 6],
        [2, 4],
      ],
    };
    const events = [
      event('audio.graph', before),
      event('audio.handler', { ctx: 1, node: 4 }, { api: 'ScriptProcessorNode.onaudioprocess' }),
      event('audio.graph', { ...before, reason: 'handler' }),
    ];
    expect(ids(events)).toEqual([]);
    expect(ids([...events, event('audio.graph', after)])).toEqual(['audio.oscillator-readback']);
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
      ...hiddenAudio(),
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
    const findings = run([event('font.local-access', {}), ...hiddenAudio()]);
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
