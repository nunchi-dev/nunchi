/**
 * Audio detectors.
 *
 * - `audio.hidden-context`: a live AudioContext in which the page reads a signal it made, whose
 *   only paths to the output device pass through a zero-gain GainNode. Silent to the listener, but
 *   the context keeps the output device active (the AliExpress case: sawtooth → Analyser →
 *   ScriptProcessor(4096) → Gain(0) → destination, never closed). Three things must hold:
 *   - The graph was hidden when the page read it, through an analyser or a processor's handler
 *     (a snapshot of the graph with the reason `hidden`).
 *   - The context ran, and was not heard, a moment after that (`audio.output`, `audible` false).
 *   - It was never heard after that either: a later sound withdraws the finding.
 *   Only a signal the page made itself can be a fingerprint (oscillators, buffers and constant
 *   sources), so one that reads live or media input alone (microphone, camera, media elements) is
 *   never reported, whatever zero gain it ends in: recording apps mute their ScriptProcessor that
 *   way. A graph that nobody reads is no fingerprint either (a context kept alive in silence).
 *   Which graph is hidden, and when a context is heard, the observer works out as it happens
 *   (main-world/instrument/audio.ts).
 * - `audio.oscillator-readback`: an oscillator analysed and read back in a live context without
 *   that silent output path.
 * - `audio.offline-render`: an OfflineAudioContext rendering an oscillator graph (the classic
 *   OfflineAudioContext + DynamicsCompressor fingerprint).
 */

import type { AudioNodeInfo, PageEvent } from '../events.ts';
import type { CompleteFinding, Confidence, FactValue } from '../findings.ts';
import { list, num, record, str, uniqueSorted } from '../util.ts';
import {
  compactFacts,
  type DetectContext,
  docScoped,
  eventsOf,
  type Indexed,
  makeFinding,
} from './common.ts';

const SILENT_GAIN = 1e-6;

/** Sources of a signal the page made itself. */
const SYNTH_SOURCE_TYPES = new Set([
  'OscillatorNode',
  'AudioBufferSourceNode',
  'ConstantSourceNode',
]);
/** Nodes that can produce a signal with no input. */
const GENERATOR_TYPES = new Set(['ScriptProcessorNode', 'AudioWorkletNode']);
const ANALYSIS_TYPES = new Set(['AnalyserNode', 'ScriptProcessorNode', 'AudioWorkletNode']);

interface Graph {
  item: Indexed;
  key: string;
  offline: boolean;
  state: string;
  reason: string;
  nodes: Map<number, AudioNodeInfo>;
  edges: [number, number][];
  destination: number | undefined;
}

interface Match {
  evidence: Indexed[];
  facts: Record<string, FactValue | undefined>;
  confidence: Confidence;
}

const CONFIDENCE_ORDER: readonly Confidence[] = ['high', 'medium', 'low'];

export function detectAudio(ctx: DetectContext): CompleteFinding[] {
  const graphs = new Map<string, Graph[]>();
  for (const item of eventsOf(ctx, 'audio.graph')) {
    const graph = parseGraph(item);
    if (!graph) continue;
    const bucket = graphs.get(graph.key) ?? [];
    bucket.push(graph);
    graphs.set(graph.key, bucket);
  }
  const readbacks = groupByContext(eventsOf(ctx, 'audio.readback'));
  const handlers = groupByContext(eventsOf(ctx, 'audio.handler'));
  const closes = groupByContext(eventsOf(ctx, 'audio.close'));
  const outputs = groupByContext(eventsOf(ctx, 'audio.output'));
  const renders = groupByContext(eventsOf(ctx, 'audio.render'));

  const hidden: Match[] = [];
  const analysed: Match[] = [];
  const offline: Match[] = [];

  for (const [key, snapshots] of graphs) {
    const made = new Set(snapshots.flatMap((s) => [...synthesized(s)]));
    const onMade = (item: Indexed) => {
      const node = num(item.event.data.node);
      return node === undefined || made.has(node);
    };
    const ctxReadbacks = readbacks.get(key) ?? [];
    const ctxHandlers = handlers.get(key) ?? [];
    const ctxCloses = closes.get(key) ?? [];
    const ctxOutputs = outputs.get(key) ?? [];
    const readbackMethods = uniqueSorted(ctxReadbacks.map((r) => methodOf(r.event)));
    const evidence = [
      ...snapshots.map((s) => s.item),
      ...ctxReadbacks,
      ...ctxHandlers,
      ...ctxCloses,
      ...ctxOutputs,
    ];

    if (snapshots[0]?.offline) {
      const ctxRenders = renders.get(key) ?? [];
      const render = ctxRenders[0];
      const graph = [...snapshots].reverse().find((s) => s.reason === 'render') ?? snapshots.at(-1);
      if (!render || !graph) continue;
      const chain = pathToDestination(graph, (n) => n.type === 'OscillatorNode');
      if (!chain) continue;
      const compressor = [...graph.nodes.values()].some((n) => n.type === 'DynamicsCompressorNode');
      offline.push({
        evidence: [...evidence, ...ctxRenders],
        facts: {
          chain,
          compressor,
          length: num(render.event.data.length),
          sampleRate: num(render.event.data.sampleRate),
        },
        confidence: compressor ? 'high' : 'medium',
      });
      continue;
    }

    const hiddenBy = snapshots.filter((s) => s.reason === 'hidden').map(hiddenChain);
    const chain = hiddenBy.find((c) => c !== undefined);
    const heard = ctxOutputs.some((o) => o.event.data.audible === true);
    const quiet = ctxOutputs.filter((o) => o.event.data.audible === false).at(-1);
    if (chain && quiet && !heard) {
      // Readbacks and handlers count only on the part of the graph the page's own signal reaches.
      const start = (snapshots.find((s) => s.reason === 'connect-destination') ?? snapshots[0])
        ?.item.event.t;
      const close = ctxCloses[0];
      const state = close ? 'closed' : (str(quiet.event.data.state) ?? 'unknown');
      hidden.push({
        evidence,
        facts: {
          chain,
          readback: uniqueSorted(ctxReadbacks.filter(onMade).map((r) => methodOf(r.event))),
          processHandler: ctxHandlers.some(onMade),
          contextClosed: close !== undefined,
          state,
          runningForMs:
            state === 'running' && start !== undefined
              ? Math.round(quiet.event.t - start)
              : undefined,
          closedAfterMs:
            close && start !== undefined ? Math.round(close.event.t - start) : undefined,
        },
        confidence: 'high',
      });
      continue;
    }

    if (ctxReadbacks.length > 0 || ctxHandlers.length > 0) {
      const analysis =
        ctxReadbacks.some(onMade) || ctxHandlers.some(onMade)
          ? snapshots.map(oscillatorToAnalysis).find((c) => c !== undefined)
          : undefined;
      if (analysis) {
        analysed.push({
          evidence,
          facts: { chain: analysis, readback: readbackMethods },
          confidence: 'medium',
        });
      }
    }
  }

  return [
    summarize('audio.hidden-context', hidden),
    summarize('audio.oscillator-readback', analysed),
    summarize('audio.offline-render', offline),
  ].filter((f): f is CompleteFinding => f !== undefined);
}

function summarize(
  id: 'audio.hidden-context' | 'audio.oscillator-readback' | 'audio.offline-render',
  matches: readonly Match[],
): CompleteFinding | undefined {
  // The facts shown are those of the match the finding's confidence comes from.
  const best = CONFIDENCE_ORDER.flatMap((c) => matches.filter((m) => m.confidence === c))[0];
  if (!best) return undefined;
  return makeFinding(
    id,
    best.confidence,
    compactFacts({ ...best.facts, contexts: matches.length }),
    matches.flatMap((m) => m.evidence),
  );
}

function parseGraph(item: Indexed): Graph | undefined {
  const data = item.event.data;
  const key = docScoped(item.event, data.ctx);
  if (!key) return undefined;
  const nodes = new Map<number, AudioNodeInfo>();
  for (const raw of list(data.nodes)) {
    const node = record(raw);
    const id = num(node?.id);
    const type = str(node?.type);
    if (!node || id === undefined || !type) continue;
    nodes.set(id, toNodeInfo(node, id, type));
  }
  const edges: [number, number][] = [];
  for (const raw of list(data.edges)) {
    const edge = list(raw);
    const from = num(edge[0]);
    const to = num(edge[1]);
    if (from !== undefined && to !== undefined) edges.push([from, to]);
  }
  return {
    item,
    key,
    offline: data.offline === true,
    state: str(data.state) ?? 'unknown',
    reason: str(data.reason) ?? 'unknown',
    nodes,
    edges,
    destination: num(data.destination),
  };
}

function toNodeInfo(raw: Record<string, unknown>, id: number, type: string): AudioNodeInfo {
  const info: AudioNodeInfo = { id, type };
  const oscillatorType = str(raw.oscillatorType);
  if (oscillatorType !== undefined) info.oscillatorType = oscillatorType;
  for (const key of ['frequency', 'gain', 'fftSize', 'bufferSize'] as const) {
    const value = num(raw[key]);
    if (value !== undefined) info[key] = value;
  }
  if (raw.gainModulated === true) info.gainModulated = true;
  const c = record(raw.compressor);
  if (c) {
    info.compressor = {
      threshold: num(c.threshold) ?? Number.NaN,
      knee: num(c.knee) ?? Number.NaN,
      ratio: num(c.ratio) ?? Number.NaN,
      attack: num(c.attack) ?? Number.NaN,
      release: num(c.release) ?? Number.NaN,
    };
  }
  return info;
}

function groupByContext(items: readonly Indexed[]): Map<string, Indexed[]> {
  const groups = new Map<string, Indexed[]>();
  for (const item of items) {
    const key = docScoped(item.event, item.event.data.ctx);
    if (!key) continue;
    const bucket = groups.get(key) ?? [];
    bucket.push(item);
    groups.set(key, bucket);
  }
  return groups;
}

function methodOf(event: PageEvent): string {
  const dot = event.api.lastIndexOf('.');
  return dot === -1 ? event.api : event.api.slice(dot + 1);
}

function successors(graph: Graph, id: number): number[] {
  return graph.edges
    .filter(([from]) => from === id)
    .map(([, to]) => to)
    .sort((a, b) => a - b);
}

/** The gain lets nothing through, and no signal drives it. */
function isZeroGain(node: AudioNodeInfo | undefined): boolean {
  return (
    node?.type === 'GainNode' &&
    node.gainModulated !== true &&
    typeof node.gain === 'number' &&
    Math.abs(node.gain) <= SILENT_GAIN
  );
}

/** Chain from a source the page made to the output, when zero gains are on every such path. */
function hiddenChain(graph: Graph): string[] | undefined {
  const { destination } = graph;
  if (graph.offline || destination === undefined) return undefined;
  const isSource = (n: AudioNodeInfo) => SYNTH_SOURCE_TYPES.has(n.type);
  const fed = new Set(graph.edges.map(([, to]) => to));
  const sounds = (n: AudioNodeInfo) =>
    isSource(n) || (GENERATOR_TYPES.has(n.type) && !fed.has(n.id));
  const isGoal = (id: number) => id === destination;
  if (findPath(graph, sounds, isGoal, (id) => !isZeroGain(graph.nodes.get(id)))) return undefined;
  return findPath(graph, isSource, isGoal)?.map((id) => describeNode(graph.nodes.get(id)));
}

/** The nodes a signal the page made reaches. */
function synthesized(graph: Graph): Set<number> {
  const reached = new Set<number>();
  const queue = [...graph.nodes.values()]
    .filter((n) => SYNTH_SOURCE_TYPES.has(n.type))
    .map((n) => n.id);
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head] as number;
    if (reached.has(id)) continue;
    reached.add(id);
    queue.push(...successors(graph, id));
  }
  return reached;
}

function oscillatorToAnalysis(graph: Graph): string[] | undefined {
  const path = findPath(
    graph,
    (n) => n.type === 'OscillatorNode',
    (id) => ANALYSIS_TYPES.has(graph.nodes.get(id)?.type ?? ''),
  );
  return path?.map((id) => describeNode(graph.nodes.get(id)));
}

function pathToDestination(
  graph: Graph,
  isStart: (n: AudioNodeInfo) => boolean,
): string[] | undefined {
  const destination = graph.destination;
  if (destination === undefined) return undefined;
  return findPath(graph, isStart, (id) => id === destination)?.map((id) =>
    describeNode(graph.nodes.get(id)),
  );
}

/**
 * Shortest path (breadth-first) from the lowest-id start node that reaches a goal, through nodes
 * that are `open` only.
 */
function findPath(
  graph: Graph,
  isStart: (n: AudioNodeInfo) => boolean,
  isGoal: (id: number) => boolean,
  open: (id: number) => boolean = () => true,
): number[] | undefined {
  const starts = [...graph.nodes.values()]
    .filter((n) => isStart(n) && open(n.id))
    .map((n) => n.id)
    .sort((a, b) => a - b);
  for (const start of starts) {
    const previous = new Map<number, number>();
    const queue = [start];
    const seen = new Set([start]);
    for (let head = 0; head < queue.length; head++) {
      const current = queue[head] as number;
      if (current !== start && isGoal(current)) {
        const path = [current];
        let cursor = current;
        for (let step = previous.get(cursor); step !== undefined; step = previous.get(cursor)) {
          cursor = step;
          path.unshift(cursor);
        }
        return path;
      }
      for (const next of successors(graph, current)) {
        if (seen.has(next) || !open(next)) continue;
        seen.add(next);
        previous.set(next, current);
        queue.push(next);
      }
    }
  }
  return undefined;
}

/** `OscillatorNode(sawtooth, 440 Hz)`, `GainNode(gain 0)`, ... */
export function describeNode(node: AudioNodeInfo | undefined): string {
  if (!node) return 'AudioNode';
  const details: string[] = [];
  if (node.oscillatorType) details.push(node.oscillatorType);
  if (typeof node.frequency === 'number') details.push(`${formatNumber(node.frequency)} Hz`);
  if (typeof node.gain === 'number') details.push(`gain ${formatNumber(node.gain)}`);
  if (typeof node.fftSize === 'number') details.push(`fftSize ${node.fftSize}`);
  if (typeof node.bufferSize === 'number') details.push(`bufferSize ${node.bufferSize}`);
  if (node.compressor) {
    const c = node.compressor;
    details.push(
      `threshold ${formatNumber(c.threshold)}, knee ${formatNumber(c.knee)}, ratio ${formatNumber(c.ratio)}, attack ${formatNumber(c.attack)}, release ${formatNumber(c.release)}`,
    );
  }
  return details.length > 0 ? `${node.type}(${details.join(', ')})` : node.type;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6)));
}
