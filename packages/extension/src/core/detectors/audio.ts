/**
 * Audio detectors.
 *
 * - `audio.hidden-context`: a live AudioContext whose only paths to the output device pass through
 *   a zero-gain GainNode while a source feeds it. Silent to the listener, but the context keeps the
 *   output device active (the AliExpress case: sawtooth → Analyser → ScriptProcessor(4096) →
 *   Gain(0) → destination, never closed). Three things must hold:
 *   - The graph is silent in a snapshot taken after it settled (a timed follow-up, or when the
 *     context is closed). Gains read while the page builds the graph are not used: the getter
 *     follows the audio thread and can still return the value from before a write.
 *   - The output was never audible: no settled snapshot shows an audible path, counting each gain
 *     at the largest value the page ever asked for (`gainMax`), from a source or from a node a
 *     source fed before through no gain that was always zero: what comes after such a gain got
 *     only silence. Ordinary sounds often start at gain 0, ramp up and fall back to 0 between two
 *     snapshots, and their oscillator is disconnected when they end. Only such a path counts: a
 *     node the browser has collected meanwhile is known from the snapshots before, and proves
 *     nothing by being gone.
 *   - The context was running at some point. One the browser keeps suspended until the user does
 *     something keeps no output device active.
 *   Only a signal the page made itself can be a fingerprint (oscillators, buffers and constant
 *   sources). Which nodes it reached is read from every connection seen over the context's life:
 *   a script can disconnect its oscillator once it has read the result. Live or media input
 *   (microphone, camera, media elements) carries none, so a graph whose only sources are inputs
 *   is never reported, whatever handler or zero gain it ends in: recording apps mute their
 *   ScriptProcessor that way. Nor is a processor without an input, which may be a recorder that
 *   is paused or waits for the microphone. A graph with both is judged by its synthesized part
 *   alone, readbacks and handlers included.
 *   A gain driven by a signal connected to its parameter (`gainModulated`) is never taken as
 *   silent.
 *   Without a readback or a process handler the finding has lower confidence, and a bare
 *   source → Gain(0) → destination with nothing that could analyse the signal has low confidence.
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
/** Live or media input: the visitor's microphone or camera, or a media element's sound. */
const INPUT_SOURCE_TYPES = new Set([
  'MediaElementAudioSourceNode',
  'MediaStreamAudioSourceNode',
  'MediaStreamTrackAudioSourceNode',
]);
/** Nodes that can produce output with no input: never taken as silent then, nor as a source. */
const GENERATOR_TYPES = new Set(['ScriptProcessorNode', 'AudioWorkletNode']);
const ANALYSIS_TYPES = new Set(['AnalyserNode', 'ScriptProcessorNode', 'AudioWorkletNode']);
/** Snapshots taken after the graph had time to settle. */
const SETTLED_REASONS = new Set(['timer', 'close']);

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
  const renders = groupByContext(eventsOf(ctx, 'audio.render'));

  const hidden: Match[] = [];
  const analysed: Match[] = [];
  const offline: Match[] = [];

  for (const [key, snapshots] of graphs) {
    const life = overLife(snapshots);
    const made = synthesized(life);
    const heard = synthesized(life, (id) => !wasAlwaysZeroGain(life.nodes.get(id)));
    const onMade = (item: Indexed) => {
      const node = num(item.event.data.node);
      return node === undefined || made.has(node);
    };
    const ctxReadbacks = readbacks.get(key) ?? [];
    const ctxHandlers = handlers.get(key) ?? [];
    const ctxCloses = closes.get(key) ?? [];
    const readbackMethods = uniqueSorted(ctxReadbacks.map((r) => methodOf(r.event)));
    const evidence = [
      ...snapshots.map((s) => s.item),
      ...ctxReadbacks,
      ...ctxHandlers,
      ...ctxCloses,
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

    const settled = snapshots.filter((s) => SETTLED_REASONS.has(s.reason));
    const silent = settled.filter((s) => hiddenChain(s, life, made) !== undefined).at(-1);
    const ran = snapshots.some((s) => s.state === 'running');
    if (silent && ran && !settled.some((s) => everAudible(s, life, heard))) {
      // Readbacks and handlers count only on the part of the graph the page's own signal reaches.
      const madeReadbacks = ctxReadbacks.filter(onMade);
      const madeHandlers = ctxHandlers.filter(onMade);
      const madeReadbackMethods = uniqueSorted(madeReadbacks.map((r) => methodOf(r.event)));
      const start = (snapshots.find((s) => s.reason === 'connect-destination') ?? snapshots[0])
        ?.item.event.t;
      const latestRunning = snapshots
        .filter((s) => s.state === 'running' && s.reason === 'timer')
        .at(-1);
      const close = ctxCloses[0];
      const closed = close !== undefined;
      hidden.push({
        evidence,
        facts: {
          chain: hiddenChain(silent, life, made),
          readback: madeReadbackMethods,
          processHandler: madeHandlers.length > 0,
          contextClosed: closed,
          state: closed ? 'closed' : (snapshots.at(-1) ?? silent).state,
          runningForMs:
            !closed && latestRunning && start !== undefined
              ? Math.round(latestRunning.item.event.t - start)
              : undefined,
          closedAfterMs:
            close && start !== undefined ? Math.round(close.event.t - start) : undefined,
        },
        confidence:
          madeReadbackMethods.length > 0 || madeHandlers.length > 0
            ? 'high'
            : [...silent.nodes.values()].some((n) => made.has(n.id) && ANALYSIS_TYPES.has(n.type))
              ? 'medium'
              : 'low',
      });
      continue;
    }

    if (ctxReadbacks.length > 0 || ctxHandlers.length > 0) {
      const chain =
        ctxReadbacks.some(onMade) || ctxHandlers.some(onMade)
          ? oscillatorToAnalysis(life)
          : undefined;
      if (chain) {
        analysed.push({
          evidence,
          facts: { chain, readback: readbackMethods },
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
  for (const key of ['frequency', 'gain', 'gainMax', 'fftSize', 'bufferSize'] as const) {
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

/** What all snapshots of a context show together: nodes as last seen, and every connection. */
type Life = Pick<Graph, 'nodes' | 'edges'>;

function overLife(snapshots: readonly Graph[]): Life {
  const nodes = new Map<number, AudioNodeInfo>();
  const edges = new Map<string, [number, number]>();
  for (const snapshot of snapshots) {
    for (const [id, node] of snapshot.nodes) nodes.set(id, node);
    for (const edge of snapshot.edges) edges.set(edge.join('>'), edge);
  }
  return { nodes, edges: [...edges.values()] };
}

function predecessors(graph: Life, id: number): number[] {
  return graph.edges.filter(([, to]) => to === id).map(([from]) => from);
}

function successors(graph: Life, id: number): number[] {
  return graph.edges
    .filter(([from]) => from === id)
    .map(([, to]) => to)
    .sort((a, b) => a - b);
}

/** The gain is zero in this snapshot, and no signal drives it. */
function isZeroGain(node: AudioNodeInfo | undefined): boolean {
  return (
    node?.type === 'GainNode' &&
    node.gainModulated !== true &&
    typeof node.gain === 'number' &&
    Math.abs(node.gain) <= SILENT_GAIN
  );
}

/** The gain is zero in this snapshot and the page never asked for anything else. */
function wasAlwaysZeroGain(node: AudioNodeInfo | undefined): boolean {
  return isZeroGain(node) && Math.abs(node?.gainMax ?? 0) <= SILENT_GAIN;
}

/**
 * No audible signal the page made reaches `id` in this snapshot: every path into it passes a zero
 * gain, or starts at live or media input.
 */
function silentAt(graph: Graph, id: number, visiting: Set<number>): boolean {
  const node = graph.nodes.get(id);
  if (isZeroGain(node)) return true;
  if (!node || SYNTH_SOURCE_TYPES.has(node.type)) return false;
  if (INPUT_SOURCE_TYPES.has(node.type)) return true;
  const preds = predecessors(graph, id);
  if (preds.length === 0) return !GENERATOR_TYPES.has(node.type);
  if (visiting.has(id)) return true;
  visiting.add(id);
  return preds.every((p) => silentAt(graph, p, visiting));
}

/**
 * Some signal reaches the output now, or did at some time before this snapshot: a path into it,
 * from a node a source feeds or fed before (`heard`), passes no gain that was always zero. Nodes
 * the browser has collected are missing from the snapshot, and described as before (`life`).
 */
function everAudible(graph: Graph, life: Life, heard: ReadonlySet<number>): boolean {
  const destination = graph.destination;
  if (graph.offline || destination === undefined) return false;
  const node = (id: number) => graph.nodes.get(id) ?? life.nodes.get(id);
  return (
    findPath(
      { nodes: life.nodes, edges: graph.edges },
      (n) => heard.has(n.id),
      (id) => id === destination,
      (id) => node(id) !== undefined && !wasAlwaysZeroGain(node(id)),
    ) !== undefined
  );
}

/**
 * Chain from a source to the output through a zero-gain node, when the output is silent. The
 * source may be gone by this snapshot: the chain then starts as it was before (`life`).
 */
function hiddenChain(graph: Graph, life: Life, made: ReadonlySet<number>): string[] | undefined {
  if (graph.offline || graph.destination === undefined) return undefined;
  const destination = graph.destination;
  const preds = predecessors(graph, destination);
  if (preds.length === 0) return undefined;
  if (!preds.every((p) => silentAt(graph, p, new Set()))) return undefined;
  const isSource = (n: AudioNodeInfo) => SYNTH_SOURCE_TYPES.has(n.type);
  const describe = (ids: readonly number[]) =>
    ids.map((id) => describeNode(graph.nodes.get(id) ?? life.nodes.get(id)));
  const muted = (ids: readonly number[]) => ids.some((id) => isZeroGain(graph.nodes.get(id)));
  const whole = findPath(graph, isSource, (id) => id === destination);
  if (whole && muted(whole)) return describe(whole);
  // What is left of a chain whose source was disconnected: from a node it fed to the output.
  for (const start of [...made].sort((a, b) => a - b)) {
    const rest = findPath(
      graph,
      (n) => n.id === start,
      (id) => id === destination,
    );
    if (!rest || !muted(rest)) continue;
    const before = findPath(life, isSource, (id) => id === start) ?? [start];
    return describe([...before, ...rest.slice(1)]);
  }
  return undefined;
}

/** The nodes a signal the page made reaches, through nodes that are `open` only. */
function synthesized(graph: Life, open: (id: number) => boolean = () => true): Set<number> {
  const reached = new Set<number>();
  const queue = [...graph.nodes.values()]
    .filter((n) => SYNTH_SOURCE_TYPES.has(n.type))
    .map((n) => n.id);
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head] as number;
    if (reached.has(id) || !open(id)) continue;
    reached.add(id);
    queue.push(...successors(graph, id));
  }
  return reached;
}

function oscillatorToAnalysis(graph: Life): string[] | undefined {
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
  graph: Life,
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
