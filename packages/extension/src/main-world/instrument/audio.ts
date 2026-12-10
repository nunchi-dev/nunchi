/**
 * Web Audio graphs. The observer follows the connections between nodes per context, and the two
 * things that tell a silent graph from a sound:
 *
 * - Whether the context was ever audible: a flag set when a connection, the start of a source or a
 *   change of a gain gives a source an open path to the speakers. It is worked out at that moment
 *   and never cleared.
 * - Whether the graph was hidden when the page read it: a signal the page made reaches the node it
 *   reads (an analyser, a processor with a handler) and the speakers, but these only through gains
 *   at zero. If the context runs and is still not audible a moment later, the observer says so
 *   (`audio.output`); and if it becomes audible after that, it says that too.
 *
 * Everything is kept as plain numbers, so it does not matter when the browser collects the nodes
 * (review findings extension-docs-r6-2 and -r7-1). What a gain is at is read from what the page
 * asked of it, since right after a write the getter may still return the old value. A gain driven
 * by a signal connected to its parameter (envelopes built that way, as in Tone.js) counts as open:
 * its value is whatever that signal makes it.
 *
 * Nodes are discovered through `connect()`, so graphs built with `create*()` factories and with
 * node constructors are both covered. What a node is, is read from an attribute only its interface
 * has, which a page cannot fake by changing prototypes or `Symbol.toStringTag` (review finding
 * extension-docs-r4-1).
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
import { append, SafeMap, SafeSet, SafeWeakMap } from '../safe.ts';

/** Nodes and connections followed per context; one that goes beyond them counts as audible. */
const MAX_NODES = 128;
const MAX_EDGES = 256;
/** Snapshots of the graph per context. */
const MAX_SNAPSHOTS = 12;
/** How long after the page read a hidden graph the context may still turn out to be audible. */
const SETTLE_MS = 1000;
const SILENT_GAIN = 1e-6;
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
/** Sources of a signal the page made itself. */
const SYNTH_SOURCE_TYPES = ['OscillatorNode', 'AudioBufferSourceNode', 'ConstantSourceNode'];
/** Nodes through which a page reads a signal. */
const ANALYSIS_TYPES = ['AnalyserNode', 'ScriptProcessorNode'];
/** Nodes that can produce a signal with no input. */
const GENERATOR_TYPES = ['ScriptProcessorNode', 'AudioWorkletNode'];

/** What the page asked of one gain, in seconds of its context's clock. */
interface Gain {
  /** Open until then: `Infinity` while nothing closes it, `-Infinity` when it is closed. */
  closesAt: number;
  /** The last moment the page scheduled it to open. */
  opensAt: number;
  /**
   * The page has not written it, and the task in which its node joined the graph may still run:
   * pages connect first and mute after, so what it was created with is not a sound yet.
   */
  fresh: boolean;
  /** A signal drives it. */
  modulated: boolean;
  /** The last value asked for, or the one it was created with. */
  value: number;
}

/** A source's life: whether it was started, and when it stops (seconds of its context's clock). */
interface Source {
  started: boolean;
  stopsAt: number;
}

interface NodeState {
  info: AudioNodeInfo;
  gain?: Gain;
  source?: Source;
  generator: boolean;
}

interface ContextState {
  id: number;
  offline: boolean;
  nodes: SafeMap<number, NodeState>;
  edges: SafeMap<string, [number, number]>;
  destination: number | undefined;
  destinationConnected: boolean;
  /** Processors with a handler: the page reads what reaches them whenever the context runs. */
  handlers: SafeSet<number>;
  /** The gains of this context that are `fresh`. */
  fresh: Gain[];
  /** The analysers and processors that a snapshot shows an oscillator to reach. */
  shown: SafeSet<number>;
  /** Counts the changes of the graph. */
  version: number;
  /** The version last looked at for a hidden graph, and the nodes its signal reaches if it is one. */
  judged: number;
  silent: SafeSet<number> | undefined;
  audible: boolean;
  /** The page read a hidden graph, and whether the context ran then or at some time after. */
  hidden: boolean;
  ran: boolean;
  /** Reported as not audible a moment after that. */
  quiet: boolean;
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

  const isAny = (names: readonly string[], type: string): boolean => {
    for (let i = 0; i < names.length; i++) if (names[i] === type) return true;
    return false;
  };

  const contexts = new SafeWeakMap<object, ContextState>();
  const nodeIds = new SafeWeakMap<object, number>();
  /** Every parameter the page wrote or connected a signal to, and those of gains in a graph. */
  const gains = new SafeWeakMap<object, Gain>();
  /** The context of each gain in a graph, by parameter. */
  const owners = new SafeWeakMap<object, object>();
  const sources = new SafeWeakMap<object, Source>();

  const numberOf = (value: unknown): number | undefined =>
    typeof value === 'number' && P.isFinite(value) ? value : undefined;
  const nowOf = (context: object): number => numberOf(currentTimeOf(context)) ?? 0;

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
        handlers: new SafeSet(),
        fresh: [],
        shown: new SafeSet(),
        version: 0,
        judged: -1,
        silent: undefined,
        audible: false,
        hidden: false,
        ran: false,
        quiet: false,
        readback: false,
        snapshots: 0,
      };
      state = created;
      contexts.set(context, created);
      if (!created.offline) {
        listen(context, 'statechange', () => safe(() => onStateChange(context, created)));
      }
    }
    return state;
  };

  const gainFor = (param: object): Gain => {
    let gain = gains.get(param);
    if (!gain) {
      // The global `Infinity`, unlike `Number.POSITIVE_INFINITY`, cannot be replaced.
      const value = P.abs(numberOf(paramValue(param)) ?? 1);
      gain = bare({
        closesAt: value > SILENT_GAIN ? Infinity : -Infinity,
        opensAt: -Infinity,
        fresh: false,
        modulated: false,
        value,
      }) as Gain;
      gains.set(param, gain);
    }
    return gain;
  };
  const sourceFor = (node: object): Source => {
    let source = sources.get(node);
    if (!source) {
      source = bare({ started: false, stopsAt: Infinity }) as Source;
      sources.set(node, source);
    }
    return source;
  };

  /** The node's number, with what is known of it now. */
  const idFor = (context: object, state: ContextState, node: object): number => {
    let id = nodeIds.get(node);
    if (id === undefined) {
      id = rec.nextId();
      nodeIds.set(node, id);
    }
    const known = state.nodes.get(id);
    if (known) {
      known.info = describe(id, node);
      return id;
    }
    if (state.nodes.size >= MAX_NODES) {
      markAudible(state);
      return id;
    }
    const info = describe(id, node);
    const added: NodeState = bare({ info, generator: isAny(GENERATOR_TYPES, info.type) });
    if (isAny(SYNTH_SOURCE_TYPES, info.type)) added.source = sourceFor(node);
    if (info.type === 'GainNode') {
      const param = gainParam(node);
      if (typeof param === 'object' && param !== null) {
        const written = gains.has(param);
        const gain = gainFor(param);
        added.gain = gain;
        owners.set(param, context);
        // At any other value the page created it with that.
        if (!written && gain.value === 1 && !state.offline) {
          gain.fresh = true;
          append(state.fresh, gain);
          if (state.fresh.length === 1) afterTask(context, state);
        }
      }
    }
    state.nodes.set(id, added);
    return id;
  };

  const describe = (id: number, node: object): AudioNodeInfo => {
    const type = typeOf(node);
    const info: AudioNodeInfo = bare({ id, type });
    if (type === 'OscillatorNode') {
      const wave = oscillatorType(node);
      if (typeof wave === 'string') info.oscillatorType = wave;
      const frequency = numberOf(paramValue(oscillatorFrequency(node)));
      if (frequency !== undefined) info.frequency = frequency;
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

  // ── Sound and silence ────────────────────────────────────────────────────────────────────────

  /** Whether a gain lets a signal through, at `now` on its context's clock. */
  const isOpen = (gain: Gain, now: number): boolean =>
    gain.modulated || now < gain.closesAt || now < gain.opensAt;

  /** Whether what it lets through is heard, and not only there until the page has set it up. */
  const isHeard = (gain: Gain, now: number): boolean => !gain.fresh && isOpen(gain, now);

  /**
   * Once this task is over, the gains the page did not write are open, and were all along: a sound
   * through one may be over by then (review finding extension-docs-r9-1).
   */
  const afterTask = (context: object, state: ContextState) => {
    const since = nowOf(context);
    rec.later(0, () => {
      const gains = state.fresh;
      state.fresh = [];
      for (let i = 0; i < gains.length; i++) (gains[i] as Gain).fresh = false;
      listenIn(context, state, since);
    });
  };

  /** The nodes a signal reaches from the nodes `from`, through the gains that `open` accepts. */
  const reached = (
    state: ContextState,
    from: readonly number[],
    open: (gain: Gain) => boolean,
  ): SafeSet<number> => {
    const seen = new SafeSet<number>();
    const queue: number[] = [];
    for (let i = 0; i < from.length; i++) append(queue, from[i] as number);
    for (let head = 0; head < queue.length; head++) {
      const id = queue[head] as number;
      if (seen.has(id)) continue;
      seen.add(id);
      state.edges.each((edge) => {
        if (edge[0] !== id || seen.has(edge[1])) return;
        const gain = state.nodes.get(edge[1])?.gain;
        if (!gain || open(gain)) append(queue, edge[1]);
      });
    }
    return seen;
  };

  /** The sources `accept` takes, and, as asked, the generators that have no input. */
  const origins = (
    state: ContextState,
    accept: (source: Source) => boolean,
    generators: boolean,
  ): number[] => {
    const fed = new SafeSet<number>();
    if (generators) state.edges.each((edge) => void fed.add(edge[1]));
    const found: number[] = [];
    state.nodes.each((node, id) => {
      if (node.source ? accept(node.source) : generators && node.generator && !fed.has(id)) {
        append(found, id);
      }
    });
    return found;
  };

  /** The context was heard, for good. */
  const markAudible = (state: ContextState) => {
    if (state.audible) return;
    state.audible = true;
    if (state.quiet) reportOutput(state, true, 'running');
  };

  /** Whether a source that plays reaches the speakers, now or since `now`. */
  const listenIn = (context: object, state: ContextState, now = nowOf(context)) => {
    const destination = state.destination;
    if (state.audible || state.offline || destination === undefined) return;
    const playing = origins(state, (source) => source.started && now < source.stopsAt, true);
    if (reached(state, playing, (gain) => isHeard(gain, now)).has(destination)) markAudible(state);
  };

  /**
   * The nodes that a signal the page made reaches, when it reaches the speakers too, but only
   * through gains at zero.
   */
  const silentOutput = (
    context: object,
    state: ContextState,
    destination: number,
  ): SafeSet<number> | undefined => {
    const synths = origins(state, () => true, false);
    const made = reached(state, synths, () => true);
    if (!made.has(destination)) return undefined;
    const now = nowOf(context);
    const all = origins(state, () => true, true);
    return reached(state, all, (gain) => isOpen(gain, now)).has(destination) ? undefined : made;
  };

  /** The page reads the node `reader`, or what reaches a processor with a handler. */
  const judge = (context: object, state: ContextState, api: string, reader?: number) => {
    const destination = state.destination;
    if (state.audible || state.hidden || state.offline || destination === undefined) return;
    // A meter reads many times a second; the graph is looked at once for each change.
    if (state.judged !== state.version) {
      state.judged = state.version;
      state.silent = silentOutput(context, state, destination);
    }
    const made = state.silent;
    if (!made) return;
    let read = reader !== undefined && made.has(reader);
    state.nodes.each((_node, id) => {
      if (state.handlers.has(id) && made.has(id)) read = true;
    });
    if (!read) return;
    state.hidden = true;
    noteRunning(context, state);
    snapshot(context, state, 'hidden', api);
    settle(context, state);
  };

  /** The analysers and processors that an oscillator reaches. */
  const analysedIn = (state: ContextState): number[] => {
    const found: number[] = [];
    const oscillators: number[] = [];
    state.nodes.each((node, id) => {
      if (node.info.type === 'OscillatorNode') append(oscillators, id);
    });
    if (oscillators.length === 0) return found;
    const made = reached(state, oscillators, () => true);
    state.nodes.each((node, id) => {
      if (made.has(id) && isAny(ANALYSIS_TYPES, node.info.type)) append(found, id);
    });
    return found;
  };

  /**
   * Whether an oscillator reaches an analyser or a processor that no snapshot shows it to reach.
   * A snapshot is taken then, whether the page reads the node yet or not: it may disconnect the
   * oscillator before it does (review findings extension-docs-r8-4 and -r9-2).
   */
  const newlyAnalysed = (state: ContextState): boolean => {
    let candidates = false;
    state.nodes.each((node, id) => {
      if (!state.shown.has(id) && isAny(ANALYSIS_TYPES, node.info.type)) candidates = true;
    });
    if (!candidates) return false;
    const analysed = analysedIn(state);
    for (let i = 0; i < analysed.length; i++) {
      if (!state.shown.has(analysed[i] as number)) return true;
    }
    return false;
  };

  /** The graph changed: it may be heard now, or be a hidden one that a handler reads. */
  const changed = (context: object, state: ContextState, api: string) => {
    state.version += 1;
    listenIn(context, state);
    if (state.handlers.size > 0) judge(context, state, api);
  };

  const reportOutput = (state: ContextState, audible: boolean, running: string) => {
    rec.record(
      'audio.output',
      'AudioContext.destination',
      bare({ ctx: state.id, audible, state: running }),
      { stack: false },
    );
  };

  /** The context of a hidden graph may be running. The page can suspend or close it any time. */
  const noteRunning = (context: object, state: ContextState) => {
    if (state.hidden && stateOf(context) === 'running') state.ran = true;
  };

  /** A moment after the page read a hidden graph: reports it if the context ran and is silent. */
  const settle = (context: object, state: ContextState) => {
    rec.later(SETTLE_MS, () => {
      noteRunning(context, state);
      listenIn(context, state);
      reportQuiet(state, `${stateOf(context) ?? 'unknown'}`);
    });
  };
  const reportQuiet = (state: ContextState, at: string) => {
    if (state.audible || state.quiet || !state.ran) return;
    state.quiet = true;
    reportOutput(state, false, at);
  };

  /** A context the browser keeps suspended until the user does something starts running. */
  const onStateChange = (context: object, state: ContextState) => {
    if (!state.hidden || state.ran) return;
    noteRunning(context, state);
    if (state.ran) settle(context, state);
  };

  const snapshot = (context: object, state: ContextState, reason: string, api: string) => {
    // Those that show a hidden graph, or the first oscillator to be analysed, are taken in any case.
    if (reason !== 'hidden' && (reason !== 'source' || state.shown.size > 0)) {
      if (state.snapshots >= MAX_SNAPSHOTS) return;
      state.snapshots += 1;
    }
    const analysed = analysedIn(state);
    for (let i = 0; i < analysed.length; i++) state.shown.add(analysed[i] as number);
    const now = nowOf(context);
    const nodes: AudioNodeInfo[] = [];
    state.nodes.each((node) => {
      // A copy: earlier snapshots may not have been sent yet.
      const info: AudioNodeInfo = bare({ ...node.info });
      if (node.gain) {
        info.gain = isOpen(node.gain, now) ? node.gain.value : 0;
        if (node.gain.modulated) info.gainModulated = true;
      }
      append(nodes, info);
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
      fingerprinting: reason === 'readback' || reason === 'render',
    });
  };

  // ── What the page does ───────────────────────────────────────────────────────────────────────

  /** The graph a gain is part of changed with it. */
  const gainChanged = (param: object, api: string) => {
    const context = owners.get(param);
    const state = context && contexts.get(context);
    if (context && state) changed(context, state, api);
  };

  /**
   * The page wrote a parameter: `values` are what it asked for, from `at` (seconds of the context's
   * clock; undefined for at once). With `drifts` the value only approaches zero, at no known time.
   */
  const written = (
    param: unknown,
    api: string,
    values: ArrayLike<unknown>,
    at: unknown,
    drifts = false,
  ) => {
    if (typeof param !== 'object' || param === null) return;
    const gain = gainFor(param);
    // What it was at until now may have been heard.
    const context = owners.get(param);
    const state = context && contexts.get(context);
    if (context && state) listenIn(context, state);
    gain.fresh = false;
    let loudest = 0;
    for (let i = 0; i < values.length && i < MAX_CURVE_VALUES; i++) {
      const raw = values[i];
      const value = numberOf(typeof raw === 'string' ? +raw : raw);
      if (value !== undefined) loudest = P.max(loudest, P.abs(value));
    }
    const time = numberOf(at);
    if (loudest > SILENT_GAIN) {
      gain.closesAt = Infinity;
      gain.value = loudest;
      if (time !== undefined) gain.opensAt = P.max(gain.opensAt, time);
    } else if (at === undefined) {
      gain.closesAt = -Infinity;
    } else if (!drifts && time !== undefined) {
      gain.closesAt = P.min(gain.closesAt, time);
    }
    gainChanged(param, api);
  };

  hookAccessor(paramProto, 'value', {
    set: (self, value) => written(self, 'AudioParam.value', [value], undefined),
  });
  // The second argument is when the value is reached, or (setTargetAtTime) where it starts to be
  // approached.
  const automation = [
    'setValueAtTime',
    'linearRampToValueAtTime',
    'exponentialRampToValueAtTime',
    'setTargetAtTime',
  ];
  for (let i = 0; i < automation.length; i++) {
    const method = automation[i] as string;
    const drifts = method === 'setTargetAtTime';
    hookMethod(paramProto, method, (self, args, _result, threw) => {
      if (threw) return;
      written(self, `AudioParam.${method}`, [arg(args, 0)], arg(args, 1) ?? 0, drifts);
    });
  }
  hookMethod(paramProto, 'setValueCurveAtTime', (self, args, _result, threw) => {
    const curve = arg(args, 0);
    if (threw || typeof curve !== 'object' || curve === null) return;
    const length = numberOf((curve as ArrayLike<unknown>).length);
    if (length === undefined) return;
    const start = numberOf(arg(args, 1)) ?? 0;
    const end = start + (numberOf(arg(args, 2)) ?? 0);
    const api = 'AudioParam.setValueCurveAtTime';
    written(self, api, curve as ArrayLike<unknown>, end);
  });

  // `start()` of oscillators and constant sources is on the interface they share; buffers have one
  // of their own.
  const sourceProtos = ['AudioScheduledSourceNode', 'AudioBufferSourceNode'];
  for (let i = 0; i < sourceProtos.length; i++) {
    const proto = protoOf(win, sourceProtos[i] as string);
    hookMethod(proto, 'start', (self, _args, _result, threw) => {
      if (threw || !isNode(self)) return;
      sourceFor(self).started = true;
      const context = contextOf(self) as object;
      const state = contexts.get(context);
      if (state) changed(context, state, 'AudioScheduledSourceNode.start');
    });
    hookMethod(proto, 'stop', (self, args, _result, threw) => {
      if (threw || !isNode(self)) return;
      const at = numberOf(arg(args, 0)) ?? 0;
      sourceFor(self).stopsAt = P.max(at, nowOf(contextOf(self) as object));
    });
  }

  hookMethod(nodeProto, 'connect', (self, args, _result, threw) => {
    const target = arg(args, 0);
    if (threw || !isNode(self)) return;
    // A signal into a parameter (review finding extension-docs-4): a gain driven this way is not
    // known to stay silent, whatever its own value says.
    if (typeof target === 'object' && target !== null && paramValue(target) !== undefined) {
      gainFor(target).modulated = true;
      gainChanged(target, 'AudioNode.connect');
      return;
    }
    if (!isNode(target)) return;
    const context = contextOf(self);
    if (typeof context !== 'object' || context === null) return;
    const state = stateFor(context);
    const from = idFor(context, state, self);
    const to = idFor(context, state, target);
    if (state.edges.size < MAX_EDGES) state.edges.set(`${from}>${to}`, [from, to]);
    else markAudible(state);
    const first = maxChannelCount(target) !== undefined && !state.destinationConnected;
    if (first) {
      state.destination = to;
      state.destinationConnected = true;
      snapshot(context, state, 'connect-destination', 'AudioNode.connect');
    }
    if (!state.offline && newlyAnalysed(state)) {
      snapshot(context, state, 'source', 'AudioNode.connect');
    }
    changed(context, state, 'AudioNode.connect');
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
    state.edges.each((edge, key) => {
      if (edge[0] === from && (only === undefined || edge[1] === only)) state.edges.delete(key);
    });
    state.version += 1;
  });

  for (let i = 0; i < ANALYSER_READBACKS.length; i++) {
    const method = ANALYSER_READBACKS[i] as string;
    hookMethod(analyserProto, method, (self, _args, _result, threw) => {
      if (threw || typeof self !== 'object' || self === null) return;
      const context = contextOf(self);
      if (typeof context !== 'object' || context === null) return;
      const state = stateFor(context);
      const node = idFor(context, state, self);
      const api = `AnalyserNode.${method}`;
      rec.record('audio.readback', api, { ctx: state.id, node }, { fingerprinting: true });
      if (!state.readback) {
        state.readback = true;
        snapshot(context, state, 'readback', api);
      }
      judge(context, state, api, node);
    });
  }

  hookAccessor(processorProto, 'onaudioprocess', {
    set: (self, value) => {
      if (typeof value !== 'function' || typeof self !== 'object' || self === null) return;
      const context = contextOf(self);
      if (typeof context !== 'object' || context === null) return;
      const state = stateFor(context);
      const node = idFor(context, state, self);
      const api = 'ScriptProcessorNode.onaudioprocess';
      rec.record('audio.handler', api, { ctx: state.id, node }, { fingerprinting: true });
      snapshot(context, state, 'handler', api);
      state.handlers.add(node);
      state.version += 1;
      judge(context, state, api);
    },
  });

  const onClose = (self: unknown) => {
    const state = typeof self === 'object' && self !== null ? contexts.get(self) : undefined;
    if (!state) return;
    rec.record('audio.close', 'AudioContext.close', { ctx: state.id });
    // It never will be heard now.
    reportQuiet(state, 'closed');
  };
  // Its state can be another one as soon as they return.
  const beforeEnd = (self: unknown) => {
    const state = typeof self === 'object' && self !== null ? contexts.get(self) : undefined;
    if (state) noteRunning(self as object, state);
  };
  hookMethod(protoOf(win, 'AudioContext'), 'close', onClose, beforeEnd);
  hookMethod(protoOf(win, 'AudioContext'), 'suspend', () => {}, beforeEnd);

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
