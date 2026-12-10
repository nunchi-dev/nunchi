/**
 * Web Audio graphs. The observer tracks connections between nodes per context and reports graph
 * snapshots at the moments that matter: the first connection to the output (`destination`), the
 * first analyser readback, a `ScriptProcessorNode` handler, offline rendering, closing (with the
 * gains at that time), and timed follow-ups for live contexts (1 s, 5 s, 30 s, and 1 s after the
 * context starts running) that show whether a silent graph keeps running.
 *
 * A snapshot reads each gain as it is at that moment, which says nothing about a sound that rose
 * and fell between two snapshots, and right after a write the getter may still return the old
 * value. So writes to audio parameters are followed too, and a snapshot carries the largest gain
 * the page asked for on each `GainNode` (`gainMax`). A gain driven by a signal connected to its
 * parameter (envelopes built that way, as in Tone.js) is marked `gainModulated`: its value is
 * whatever that signal makes it, which the getter does not show.
 *
 * Nodes are discovered through `connect()`, so graphs built with `create*()` factories and with
 * node constructors are both covered. Node references are weak; a context never keeps the page's
 * nodes alive. What a node is, is read from an attribute only its interface has, which a page
 * cannot fake by changing prototypes or `Symbol.toStringTag` (review finding extension-docs-r4-1).
 */

import type { AudioNodeInfo } from '../../core/events.ts';
import {
  arg,
  bare,
  getterOf,
  hookAccessor,
  hookMethod,
  methodOf,
  protoOf,
  safe,
  type Win,
} from '../hooks.ts';
import { P } from '../pristine.ts';
import type { Recorder } from '../recorder.ts';
import { append, derefOf, SafeMap, SafeWeakMap, SafeWeakSet } from '../safe.ts';

const MAX_NODES = 128;
const MAX_EDGES = 256;
/** Snapshots per context taken while the page builds or uses the graph. */
const MAX_SNAPSHOTS = 12;
/** Snapshots per context taken once the graph had time to settle: follow-ups and closing. */
const MAX_SETTLED_SNAPSHOTS = 8;
const LIVE_FOLLOW_UPS_MS = [1000, 5000, 30000];
/** Follow-ups for a context that starts running later (the browser held it until a gesture). */
const MAX_RESUME_FOLLOW_UPS = 3;
/**
 * A gain whose first write takes effect this long after the node joined the graph was in effect,
 * and possibly heard, until then; one replaced sooner was still being set up.
 */
const INITIAL_GAIN_GRACE_MS = 100;
/** Values of an automation curve that are looked at. */
const MAX_CURVE_VALUES = 512;
const ANALYSER_READBACKS = [
  'getFloatFrequencyData',
  'getByteFrequencyData',
  'getFloatTimeDomainData',
  'getByteTimeDomainData',
];
/** Node interfaces told apart by an attribute only they define. */
const NODE_BRANDS = [
  ['GainNode', 'gain'],
  ['OscillatorNode', 'frequency'],
  ['AnalyserNode', 'fftSize'],
  ['ScriptProcessorNode', 'bufferSize'],
  ['DynamicsCompressorNode', 'threshold'],
  ['AudioDestinationNode', 'maxChannelCount'],
  ['AudioBufferSourceNode', 'playbackRate'],
  ['ConstantSourceNode', 'offset'],
  ['MediaElementAudioSourceNode', 'mediaElement'],
  ['MediaStreamAudioSourceNode', 'mediaStream'],
  ['AudioWorkletNode', 'port'],
  ['BiquadFilterNode', 'Q'],
  ['DelayNode', 'delayTime'],
  ['StereoPannerNode', 'pan'],
  ['PannerNode', 'panningModel'],
  ['WaveShaperNode', 'oversample'],
  ['ConvolverNode', 'normalize'],
  ['MediaStreamAudioDestinationNode', 'stream'],
] as const;
/** Those without one, told apart by their prototype. */
const NODE_PROTOTYPES = [
  'MediaStreamTrackAudioSourceNode',
  'ChannelMergerNode',
  'ChannelSplitterNode',
  'IIRFilterNode',
];

interface ContextState {
  id: number;
  offline: boolean;
  nodes: SafeMap<number, WeakRef<object>>;
  edges: SafeMap<string, [number, number]>;
  destination: number | undefined;
  destinationConnected: boolean;
  readback: boolean;
  snapshots: number;
  settledSnapshots: number;
  resumeFollowUps: number;
}

/** What the page asked of one `AudioParam`. */
interface ParamWrites {
  max: number;
  /**
   * A first write made before the node joined the graph that takes effect at a later time: that
   * time (in context seconds) and the value the parameter keeps until then.
   */
  deferred?: { at: number; initial: number };
}

/** A gain's node joined the graph before the page wrote the gain: when, its value, its context. */
interface Unwritten {
  since: number;
  initial: number;
  context: object;
}

export function instrumentAudio(win: Win, rec: Recorder): void {
  const nodeProto = protoOf(win, 'AudioNode');
  if (!nodeProto) return;
  const contextOf = getterOf(nodeProto, 'context');
  const baseContextProto = protoOf(win, 'BaseAudioContext');
  const stateOf = getterOf(baseContextProto, 'state');
  const sampleRateOf = getterOf(baseContextProto, 'sampleRate');
  const currentTimeOf = getterOf(baseContextProto, 'currentTime');
  const offlineProto = protoOf(win, 'OfflineAudioContext');
  const offlineLengthOf = getterOf(offlineProto, 'length');
  const destinationProto = protoOf(win, 'AudioDestinationNode');
  const paramProto = protoOf(win, 'AudioParam');
  const paramValue = getterOf(paramProto, 'value');
  const listen = methodOf(protoOf(win, 'EventTarget'), 'addEventListener');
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
  // Indexed loops and no iterators here and below: child frames are instrumented, and graphs are
  // read, while page scripts run (see safe.ts).
  const compressorNames = ['threshold', 'knee', 'ratio', 'attack', 'release'];
  const compressorParams: ((self: unknown) => unknown)[] = [];
  for (let i = 0; i < compressorNames.length; i++) {
    append(compressorParams, getterOf(compressorProto, compressorNames[i] as string));
  }
  const maxChannelCount = getterOf(destinationProto, 'maxChannelCount');
  const brands: { name: string; get: (self: unknown) => unknown }[] = [];
  for (let i = 0; i < NODE_BRANDS.length; i++) {
    const brand = NODE_BRANDS[i] as (typeof NODE_BRANDS)[number];
    const proto = protoOf(win, brand[0]);
    // The attribute's own getter on this interface: an inherited one would match others too.
    if (proto && P.getOwnPropertyDescriptor(proto, brand[1])?.get) {
      append(brands, bare({ name: brand[0], get: getterOf(proto, brand[1]) }));
    }
  }
  const prototypes: { name: string; proto: object }[] = [];
  for (let i = 0; i < NODE_PROTOTYPES.length; i++) {
    const name = NODE_PROTOTYPES[i] as string;
    const proto = protoOf(win, name);
    if (proto) append(prototypes, bare({ name, proto }));
  }

  const contexts = new SafeWeakMap<object, ContextState>();
  const nodeIds = new SafeWeakMap<object, number>();
  /** Parameters the page has written, by parameter. */
  const writes = new SafeWeakMap<object, ParamWrites>();
  /** Gains not written when their node joined the graph. */
  const unwritten = new SafeWeakMap<object, Unwritten>();
  /** Parameters a node's output is connected to. */
  const modulated = new SafeWeakSet<object>();

  const numberOf = (value: unknown): number | undefined =>
    typeof value === 'number' && P.isFinite(value) ? value : undefined;
  /** Seconds from now until `at` on the context's clock is due. */
  const ahead = (context: object, at: number): number =>
    // The global `Infinity`, unlike `Number.POSITIVE_INFINITY`, cannot be replaced.
    at - (numberOf(currentTimeOf(context)) ?? Infinity);
  const GRACE_S = INITIAL_GAIN_GRACE_MS / 1000;

  const types = new SafeWeakMap<object, string>();
  /** The interface of a node, whatever the page made of its prototype or its tag. */
  const typeOf = (node: object): string => {
    let type = types.get(node);
    if (type !== undefined) return type;
    for (let i = 0; i < brands.length && type === undefined; i++) {
      const brand = brands[i] as (typeof brands)[number];
      if (brand.get(node) !== undefined) type = brand.name;
    }
    let proto = P.getPrototypeOf(node);
    for (let depth = 0; proto && type === undefined && depth < 32; depth++) {
      for (let i = 0; i < prototypes.length; i++) {
        const known = prototypes[i] as (typeof prototypes)[number];
        if (known.proto === proto) type = known.name;
      }
      proto = P.getPrototypeOf(proto);
    }
    type ??= 'AudioNode';
    types.set(node, type);
    return type;
  };
  /** A real `AudioNode`: the `context` attribute works on it. */
  const isNode = (value: unknown): value is object =>
    typeof value === 'object' && value !== null && contextOf(value) !== undefined;

  const stateFor = (context: object): ContextState => {
    let state = contexts.get(context);
    if (!state) {
      const created: ContextState = {
        id: rec.nextId(),
        // Only an offline context has the attribute, whatever the page did to its prototype.
        offline: offlineLengthOf(context) !== undefined,
        nodes: new SafeMap(),
        edges: new SafeMap(),
        destination: undefined,
        destinationConnected: false,
        readback: false,
        snapshots: 0,
        settledSnapshots: 0,
        resumeFollowUps: 0,
      };
      state = created;
      contexts.set(context, created);
      if (!created.offline) {
        listen(context, 'statechange', () => safe(() => onStateChange(context, created)));
      }
    }
    return state;
  };

  const idFor = (state: ContextState, node: object): number => {
    let id = nodeIds.get(node);
    if (id === undefined) {
      id = rec.nextId();
      nodeIds.set(node, id);
      // Only a GainNode has `gain`.
      const param = gainParam(node);
      const context = contextOf(node);
      if (
        typeof param === 'object' &&
        param !== null &&
        typeof context === 'object' &&
        context !== null
      ) {
        const entry = writes.get(param);
        if (!entry) {
          const initial = numberOf(paramValue(param)) ?? 1;
          unwritten.set(param, { since: rec.clock(), initial, context });
        } else if (entry.deferred) {
          // Written before joining, for a time still ahead: the value until then is heard.
          if (ahead(context, entry.deferred.at) > GRACE_S) {
            entry.max = P.max(entry.max, P.abs(entry.deferred.initial));
          }
          delete entry.deferred;
        }
      }
    }
    if (!state.nodes.has(id) && state.nodes.size < MAX_NODES)
      state.nodes.set(id, new P.WeakRef(node));
    return id;
  };

  /**
   * The page wrote a parameter: `values` are what it asked for. `fromCurrent` is for automation
   * that moves from the current value (ramps, `setTargetAtTime`), which is then heard on the way;
   * `at` is when a scheduled value takes effect, in context seconds (`setValueAtTime`, curves).
   */
  const written = (
    param: unknown,
    values: ArrayLike<unknown>,
    fromCurrent: boolean,
    at?: unknown,
  ) => {
    if (typeof param !== 'object' || param === null) return;
    let entry = writes.get(param);
    if (!entry) {
      entry = bare({ max: 0 }) as ParamWrites;
      writes.set(param, entry);
      // First write: until it takes effect the parameter keeps the value its node was created
      // with, which counts when the node was in the graph for a while by then.
      const start = numberOf(at);
      const before = unwritten.get(param);
      if (before) {
        if (
          fromCurrent ||
          rec.clock() - before.since > INITIAL_GAIN_GRACE_MS ||
          (start !== undefined && ahead(before.context, start) > GRACE_S)
        ) {
          entry.max = P.abs(before.initial);
        }
      } else if (fromCurrent) {
        entry.max = P.abs(numberOf(paramValue(param)) ?? 0);
      } else if (start !== undefined) {
        // Until the scheduled time the getter still returns the value from before the write.
        entry.deferred = bare({ at: start, initial: numberOf(paramValue(param)) ?? 1 });
      }
    }
    for (let i = 0; i < values.length && i < MAX_CURVE_VALUES; i++) {
      const raw = values[i];
      const value = numberOf(typeof raw === 'string' ? +raw : raw);
      if (value !== undefined && P.abs(value) > entry.max) entry.max = P.abs(value);
    }
  };

  const describe = (id: number, node: object): AudioNodeInfo => {
    const type = typeOf(node);
    const info: AudioNodeInfo = bare({ id, type });
    if (type === 'OscillatorNode') {
      const wave = oscillatorType(node);
      if (typeof wave === 'string') info.oscillatorType = wave;
      const frequency = numberOf(paramValue(oscillatorFrequency(node)));
      if (frequency !== undefined) info.frequency = frequency;
    } else if (type === 'GainNode') {
      const param = gainParam(node);
      const gain = numberOf(paramValue(param));
      if (gain !== undefined) info.gain = gain;
      const entry = typeof param === 'object' && param !== null ? writes.get(param) : undefined;
      if (entry) info.gainMax = entry.max;
      if (typeof param === 'object' && param !== null && modulated.has(param)) {
        info.gainModulated = true;
      }
    } else if (type === 'AnalyserNode') {
      const size = numberOf(fftSize(node));
      if (size !== undefined) info.fftSize = size;
    } else if (type === 'ScriptProcessorNode') {
      const size = numberOf(bufferSize(node));
      if (size !== undefined) info.bufferSize = size;
    } else if (type === 'DynamicsCompressorNode') {
      const values: number[] = [];
      for (let i = 0; i < compressorParams.length; i++) {
        const get = compressorParams[i] as (self: unknown) => unknown;
        append(values, numberOf(paramValue(get(node))) ?? NaN);
      }
      info.compressor = bare({
        threshold: values[0] ?? NaN,
        knee: values[1] ?? NaN,
        ratio: values[2] ?? NaN,
        attack: values[3] ?? NaN,
        release: values[4] ?? NaN,
      });
    }
    return info;
  };

  const snapshot = (context: object, state: ContextState, reason: string, api: string) => {
    // Settled snapshots have their own budget: a page that keeps using the graph cannot use up
    // the ones that decide whether it stayed silent.
    if (reason === 'timer' || reason === 'close') {
      if (state.settledSnapshots >= MAX_SETTLED_SNAPSHOTS) return;
      state.settledSnapshots += 1;
    } else {
      if (state.snapshots >= MAX_SNAPSHOTS) return;
      state.snapshots += 1;
    }
    const nodes: AudioNodeInfo[] = [];
    state.nodes.each((ref, id) => {
      const node = derefOf(ref);
      if (node) append(nodes, describe(id, node));
    });
    const edges: [number, number][] = [];
    state.edges.each((edge) => append(edges, edge));
    const data: Record<string, unknown> = bare({
      ctx: state.id,
      offline: state.offline,
      state: `${stateOf(context) ?? 'unknown'}`,
      sampleRate: numberOf(sampleRateOf(context)) ?? 0,
      reason,
      nodes,
      edges,
    });
    if (state.destination !== undefined) data.destination = state.destination;
    rec.record('audio.graph', api, data, {
      stack: reason !== 'timer',
      fingerprinting: reason === 'readback' || reason === 'render',
    });
  };

  const followUp = (context: object, state: ContextState, delay: number) => {
    rec.later(delay, () => snapshot(context, state, 'timer', 'AudioContext.state'));
  };

  /**
   * A context the browser keeps suspended until the user does something starts running after the
   * timed follow-ups may all have passed: look again once it runs.
   */
  const onStateChange = (context: object, state: ContextState) => {
    if (!state.destinationConnected || state.resumeFollowUps >= MAX_RESUME_FOLLOW_UPS) return;
    if (stateOf(context) !== 'running') return;
    state.resumeFollowUps += 1;
    followUp(context, state, LIVE_FOLLOW_UPS_MS[0] as number);
  };

  hookAccessor(paramProto, 'value', {
    set: (self, value) => written(self, [value], false),
  });
  const automation: [string, boolean][] = [
    ['setValueAtTime', false],
    ['linearRampToValueAtTime', true],
    ['exponentialRampToValueAtTime', true],
    ['setTargetAtTime', true],
  ];
  for (let i = 0; i < automation.length; i++) {
    const method = (automation[i] as [string, boolean])[0];
    const fromCurrent = (automation[i] as [string, boolean])[1];
    hookMethod(paramProto, method, (self, args, _result, threw) => {
      if (!threw)
        written(self, [arg(args, 0)], fromCurrent, fromCurrent ? undefined : arg(args, 1));
    });
  }
  hookMethod(paramProto, 'setValueCurveAtTime', (self, args, _result, threw) => {
    const curve = arg(args, 0);
    if (threw || typeof curve !== 'object' || curve === null) return;
    const length = numberOf((curve as ArrayLike<unknown>).length);
    if (length !== undefined) written(self, curve as ArrayLike<unknown>, false, arg(args, 1));
  });

  hookMethod(nodeProto, 'connect', (self, args, _result, threw) => {
    const target = arg(args, 0);
    if (threw || !isNode(self)) return;
    // A signal into a parameter (review finding extension-docs-4): a gain driven this way is not
    // known to stay silent, whatever its own value says.
    if (typeof target === 'object' && target !== null && paramValue(target) !== undefined) {
      modulated.add(target);
      return;
    }
    if (!isNode(target)) return;
    const context = contextOf(self);
    if (typeof context !== 'object' || context === null) return;
    const state = stateFor(context);
    const from = idFor(state, self);
    const to = idFor(state, target);
    if (state.edges.size < MAX_EDGES) state.edges.set(`${from}>${to}`, [from, to]);
    if (maxChannelCount(target) === undefined) return;
    state.destination = to;
    if (state.destinationConnected) return;
    state.destinationConnected = true;
    snapshot(context, state, 'connect-destination', 'AudioNode.connect');
    if (!state.offline) {
      for (let i = 0; i < LIVE_FOLLOW_UPS_MS.length; i++) {
        followUp(context, state, LIVE_FOLLOW_UPS_MS[i] as number);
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
    const target = arg(args, 0);
    // disconnect(AudioParam, ...) does not change node-to-node edges.
    if (target !== undefined && typeof target !== 'number' && !isNode(target)) return;
    const only = isNode(target) ? nodeIds.get(target) : undefined;
    let intoDestination = false;
    state.edges.each((edge, key) => {
      if (edge[0] !== from || (only !== undefined && edge[1] !== only)) return;
      state.edges.delete(key);
      if (edge[1] === state.destination) intoDestination = true;
    });
    if (intoDestination)
      snapshot(context as object, state, 'disconnect-destination', 'AudioNode.disconnect');
  });

  for (let i = 0; i < ANALYSER_READBACKS.length; i++) {
    const method = ANALYSER_READBACKS[i] as string;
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
