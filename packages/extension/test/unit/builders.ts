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
/** The AliExpress graph. `gainMax` is the largest gain the page asked for (absent: never written). */
export function silentGraph(
  reason: string,
  state = 'running',
  gain = 0,
  gainMax?: number,
): Record<string, unknown> {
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
      node(5, 'GainNode', gainMax === undefined ? { gain } : { gain, gainMax }),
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
