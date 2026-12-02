/**
 * Web Audio graphs. The observer tracks connections between nodes per context and reports graph
 * snapshots at the moments that matter: the first connection to the output (`destination`), the
 * first analyser readback, a `ScriptProcessorNode` handler, offline rendering, closing (with the
 * gains at that time), and timed follow-ups for live contexts (1 s, 5 s, 30 s) that show whether a
 * silent graph keeps running.
 *
 * Nodes are discovered through `connect()`, so graphs built with `create*()` factories and with
 * node constructors are both covered. Node references are weak; a context never keeps the page's
 * nodes alive.
 */

import type { AudioNodeInfo } from '../../core/events.ts';
import {
  getterOf,
  hookAccessor,
  hookMethod,
  isInstance,
  protoOf,
  tagOf,
  type Win,
} from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';

const MAX_NODES = 128;
const MAX_EDGES = 256;
const MAX_SNAPSHOTS = 12;
const LIVE_FOLLOW_UPS_MS = [1000, 5000, 30000];
const ANALYSER_READBACKS = [
  'getFloatFrequencyData',
  'getByteFrequencyData',
  'getFloatTimeDomainData',
  'getByteTimeDomainData',
];

interface ContextState {
  id: number;
  offline: boolean;
  nodes: Map<number, WeakRef<object>>;
  edges: Map<string, [number, number]>;
  destination: number | undefined;
  destinationConnected: boolean;
  readback: boolean;
  snapshots: number;
}

export function instrumentAudio(win: Win, rec: Recorder): void {
  const nodeProto = protoOf(win, 'AudioNode');
  if (!nodeProto) return;
  const contextOf = getterOf(nodeProto, 'context');
  const baseContextProto = protoOf(win, 'BaseAudioContext');
  const stateOf = getterOf(baseContextProto, 'state');
  const sampleRateOf = getterOf(baseContextProto, 'sampleRate');
  const offlineProto = protoOf(win, 'OfflineAudioContext');
  const offlineLengthOf = getterOf(offlineProto, 'length');
  const destinationProto = protoOf(win, 'AudioDestinationNode');
  const paramValue = getterOf(protoOf(win, 'AudioParam'), 'value');
  const oscillatorProto = protoOf(win, 'OscillatorNode');
  const oscillatorType = getterOf(oscillatorProto, 'type');
  const oscillatorFrequency = getterOf(oscillatorProto, 'frequency');
  const gainProto = protoOf(win, 'GainNode');
  const gainParam = getterOf(gainProto, 'gain');
  const analyserProto = protoOf(win, 'AnalyserNode');
  const fftSize = getterOf(analyserProto, 'fftSize');
  const processorProto = protoOf(win, 'ScriptProcessorNode');
  const bufferSize = getterOf(processorProto, 'bufferSize');
  const compressorProto = protoOf(win, 'DynamicsCompressorNode');
  const compressorParams = (['threshold', 'knee', 'ratio', 'attack', 'release'] as const).map(
    (name) => [name, getterOf(compressorProto, name)] as const,
  );

  const contexts = new P.WeakMap<object, ContextState>();
  const nodeIds = new P.WeakMap<object, number>();

  const stateFor = (context: object): ContextState => {
    let state = contexts.get(context);
    if (!state) {
      state = {
        id: rec.nextId(),
        offline: isInstance(context, offlineProto),
        nodes: new P.Map(),
        edges: new P.Map(),
        destination: undefined,
        destinationConnected: false,
        readback: false,
        snapshots: 0,
      };
      contexts.set(context, state);
    }
    return state;
  };

  const idFor = (state: ContextState, node: object): number => {
    let id = nodeIds.get(node);
    if (id === undefined) {
      id = rec.nextId();
      nodeIds.set(node, id);
    }
    if (!state.nodes.has(id) && state.nodes.size < MAX_NODES)
      state.nodes.set(id, new P.WeakRef(node));
    return id;
  };

  const numberOf = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;

  const describe = (id: number, node: object): AudioNodeInfo => {
    const info: AudioNodeInfo = { id, type: tagOf(node) };
    if (isInstance(node, oscillatorProto)) {
      const type = oscillatorType(node);
      if (typeof type === 'string') info.oscillatorType = type;
      const frequency = numberOf(paramValue(oscillatorFrequency(node)));
      if (frequency !== undefined) info.frequency = frequency;
    } else if (isInstance(node, gainProto)) {
      const gain = numberOf(paramValue(gainParam(node)));
      if (gain !== undefined) info.gain = gain;
    } else if (isInstance(node, analyserProto)) {
      const size = numberOf(fftSize(node));
      if (size !== undefined) info.fftSize = size;
    } else if (isInstance(node, processorProto)) {
      const size = numberOf(bufferSize(node));
      if (size !== undefined) info.bufferSize = size;
    } else if (isInstance(node, compressorProto)) {
      const values = compressorParams.map(
        ([, get]) => numberOf(paramValue(get(node))) ?? Number.NaN,
      );
      info.compressor = {
        threshold: values[0] ?? Number.NaN,
        knee: values[1] ?? Number.NaN,
        ratio: values[2] ?? Number.NaN,
        attack: values[3] ?? Number.NaN,
        release: values[4] ?? Number.NaN,
      };
    }
    return info;
  };

  const snapshot = (context: object, state: ContextState, reason: string, api: string) => {
    if (state.snapshots >= MAX_SNAPSHOTS) return;
    state.snapshots += 1;
    const nodes: AudioNodeInfo[] = [];
    for (const [id, ref] of state.nodes) {
      const node = ref.deref();
      if (node) nodes.push(describe(id, node));
    }
    const data: Record<string, unknown> = {
      ctx: state.id,
      offline: state.offline,
      state: String(stateOf(context) ?? 'unknown'),
      sampleRate: numberOf(sampleRateOf(context)) ?? 0,
      reason,
      nodes,
      edges: [...state.edges.values()],
    };
    if (state.destination !== undefined) data.destination = state.destination;
    rec.record('audio.graph', api, data, {
      stack: reason !== 'timer',
      fingerprinting: reason === 'readback' || reason === 'render',
    });
  };

  hookMethod(nodeProto, 'connect', (self, args, _result, threw) => {
    const target = args[0];
    if (threw || !isInstance(self, nodeProto) || !isInstance(target, nodeProto)) return;
    const context = contextOf(self);
    if (typeof context !== 'object' || context === null) return;
    const state = stateFor(context);
    const from = idFor(state, self as object);
    const to = idFor(state, target as object);
    if (state.edges.size < MAX_EDGES) state.edges.set(`${from}>${to}`, [from, to]);
    if (!isInstance(target, destinationProto)) return;
    state.destination = to;
    if (state.destinationConnected) return;
    state.destinationConnected = true;
    snapshot(context, state, 'connect-destination', 'AudioNode.connect');
    if (!state.offline) {
      for (const delay of LIVE_FOLLOW_UPS_MS) {
        rec.later(delay, () => snapshot(context, state, 'timer', 'AudioContext.state'));
      }
    }
  });

  hookMethod(nodeProto, 'disconnect', (self, args, _result, threw) => {
    if (threw || typeof self !== 'object' || self === null) return;
    const context = contextOf(self);
    const state =
      typeof context === 'object' && context !== null ? contexts.get(context) : undefined;
    const from = nodeIds.get(self);
    if (!state || from === undefined) return;
    const target = args[0];
    // disconnect(AudioParam, ...) does not change node-to-node edges.
    if (target !== undefined && typeof target !== 'number' && !isInstance(target, nodeProto))
      return;
    const only = isInstance(target, nodeProto) ? nodeIds.get(target as object) : undefined;
    let intoDestination = false;
    for (const [key, [a, b]] of state.edges) {
      if (a !== from || (only !== undefined && b !== only)) continue;
      state.edges.delete(key);
      if (b === state.destination) intoDestination = true;
    }
    if (intoDestination)
      snapshot(context as object, state, 'disconnect-destination', 'AudioNode.disconnect');
  });

  for (const method of ANALYSER_READBACKS) {
    hookMethod(analyserProto, method, (self, _args, _result, threw) => {
      if (threw || typeof self !== 'object' || self === null) return;
      const context = contextOf(self);
      if (typeof context !== 'object' || context === null) return;
      const state = stateFor(context);
      const node = idFor(state, self);
      const api = `AnalyserNode.${method}`;
      rec.record('audio.readback', api, { ctx: state.id, node }, { fingerprinting: true });
      if (!state.readback) {
        state.readback = true;
        snapshot(context, state, 'readback', api);
      }
    });
  }

  hookAccessor(processorProto, 'onaudioprocess', {
    set: (self, value) => {
      if (typeof value !== 'function' || typeof self !== 'object' || self === null) return;
      const context = contextOf(self);
      if (typeof context !== 'object' || context === null) return;
      const state = stateFor(context);
      const node = idFor(state, self);
      const api = 'ScriptProcessorNode.onaudioprocess';
      rec.record('audio.handler', api, { ctx: state.id, node }, { fingerprinting: true });
      snapshot(context, state, 'handler', api);
    },
  });

  hookMethod(protoOf(win, 'AudioContext'), 'close', (self) => {
    const state = typeof self === 'object' && self !== null ? contexts.get(self) : undefined;
    if (!state) return;
    rec.record('audio.close', 'AudioContext.close', { ctx: state.id });
    // The graph as it was when the page closed it: whether anything was audible by then.
    if (state.destinationConnected) {
      snapshot(self as object, state, 'close', 'AudioContext.close');
    }
  });

  hookMethod(offlineProto, 'startRendering', (self, _args, _result, threw) => {
    if (threw || typeof self !== 'object' || self === null) return;
    const state = stateFor(self);
    const api = 'OfflineAudioContext.startRendering';
    rec.record(
      'audio.render',
      api,
      {
        ctx: state.id,
        length: numberOf(offlineLengthOf(self)) ?? 0,
        sampleRate: numberOf(sampleRateOf(self)) ?? 0,
      },
      { fingerprinting: true },
    );
    snapshot(self, state, 'render', api);
  });
}
