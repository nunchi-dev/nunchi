import type { AudioNodeInfo, DocRef, EventKind, PageEvent } from '../../src/core/events.ts';

export const PAGE = 'https://shop.example/product/1';
export const DOC: DocRef = { id: 'doc-1', url: PAGE, top: true };
export const TRACKER = 'https://cdn.tracker.example/fp.js';

let seq = 0;

export function event(
  kind: EventKind,
  data: Record<string, unknown>,
  options: { api?: string; script?: string | null; t?: number; doc?: DocRef } = {},
): PageEvent {
  seq += 1;
  const result: PageEvent = {
    seq,
    t: options.t ?? seq * 10,
    kind,
    api: options.api ?? kind,
    data,
    doc: options.doc ?? DOC,
  };
  if (options.script !== null)
    result.script = { url: options.script ?? TRACKER, line: 1, col: seq };
  return result;
}

export function node(id: number, type: string, extra: Partial<AudioNodeInfo> = {}): AudioNodeInfo {
  return { id, type, ...extra };
}

/** The AliExpress graph: sawtooth → analyser → script processor (4096) → gain 0 → destination. */
export function silentGraph(
  reason: string,
  state = 'running',
  gain = 0,
): Record<string, unknown> & { nodes: AudioNodeInfo[]; edges: [number, number][] } {
  return {
    ctx: 1,
    offline: false,
    state,
    sampleRate: 48000,
    reason,
    nodes: [
      node(2, 'OscillatorNode', { oscillatorType: 'sawtooth', frequency: 440 }),
      node(3, 'AnalyserNode', { fftSize: 2048 }),
      node(4, 'ScriptProcessorNode', { bufferSize: 4096 }),
      node(5, 'GainNode', { gain }),
      node(6, 'AudioDestinationNode'),
    ],
    edges: [
      [2, 3],
      [3, 4],
      [4, 5],
      [5, 6],
    ],
    destination: 6,
  };
}

/** What the observer says of a context a moment after a hidden graph was read, or later. */
export function audioOutput(audible: boolean, t: number, ctx = 1, state = 'running'): PageEvent {
  return event('audio.output', { ctx, audible, state }, { t, script: null });
}

/** A page that reads that graph, and is silent a second later. */
export function hiddenAudio(t = 100): PageEvent[] {
  return [
    event('audio.graph', silentGraph('connect-destination'), { t }),
    event('audio.handler', { ctx: 1, node: 4 }, { api: 'ScriptProcessorNode.onaudioprocess', t }),
    event('audio.graph', silentGraph('hidden'), { t }),
    event('audio.readback', { ctx: 1, node: 3 }, { api: 'AnalyserNode.getFloatFrequencyData', t }),
    audioOutput(false, t + 1000),
  ];
}
