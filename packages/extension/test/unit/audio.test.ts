/**
 * What the observer reports of a Web Audio graph: whether the page read one it keeps silent, and
 * whether its context was ever heard (review findings extension-docs-4, -r6-1, -r6-2, -r7-1 and
 * -r7-2), also while the page lies about the objects in it (extension-docs-r4-1). A browser is not
 * needed for that: the classes here refuse receivers of another interface, as the browser's do,
 * which is how the observer tells nodes apart, and their clock is the test's.
 */

import { describe, expect, it } from 'vitest';
import type { AudioGraphData, AudioOutputData, EventKind } from '../../src/core/events.ts';
import type { Win } from '../../src/main-world/hooks.ts';
import { instrumentAudio } from '../../src/main-world/instrument/audio.ts';
import type { Recorder } from '../../src/main-world/recorder.ts';

/** Milliseconds of the document, which the contexts' clocks follow. */
interface Clock {
  ms: number;
}

function fakeAudio(clock: Clock = { ms: 0 }) {
  class AudioParam {
    #value: number;
    constructor(value: number) {
      this.#value = value;
    }
    get value(): number {
      return this.#value;
    }
    set value(value: number) {
      this.#value = value;
    }
    // The getter follows the audio thread: it still returns the value from before.
    setValueAtTime(_value: number, _at: number): AudioParam {
      return this.#value === undefined ? this : this;
    }
    linearRampToValueAtTime(_value: number, _at: number): AudioParam {
      return this;
    }
    setTargetAtTime(_value: number, _at: number, _constant: number): AudioParam {
      return this;
    }
    setValueCurveAtTime(_values: number[], _at: number, _duration: number): AudioParam {
      return this;
    }
  }
  class BaseAudioContext extends EventTarget {
    #state = 'running';
    #destination: AudioDestinationNode | undefined;
    get destination(): AudioNode {
      this.#destination ??= new AudioDestinationNode(this);
      return this.#destination;
    }
    get state(): string {
      return this.#state;
    }
    get sampleRate(): number {
      return this.#state === '' ? 0 : 44100;
    }
    get currentTime(): number {
      return this.#state === '' ? -1 : clock.ms / 1000;
    }
    /** The event comes later than the state changes; `told` false stands for before it does. */
    become(state: string, told = true): void {
      this.#state = state;
      if (told) this.dispatchEvent(new Event('statechange'));
    }
  }
  class AudioContext extends BaseAudioContext {
    // Chromium's state changes before they return.
    close(): void {
      this.become('closed');
    }
    suspend(): void {
      this.become('suspended');
    }
  }
  class OfflineAudioContext extends BaseAudioContext {
    #length = 1;
    get length(): number {
      return this.#length;
    }
  }
  class AudioNode extends EventTarget {
    #context: BaseAudioContext;
    constructor(context: BaseAudioContext) {
      super();
      this.#context = context;
    }
    get context(): BaseAudioContext {
      return this.#context;
    }
    connect(target: unknown): unknown {
      return this.#context ? target : undefined;
    }
    disconnect(_target?: unknown): void {}
  }
  class AudioDestinationNode extends AudioNode {
    #channels = 2;
    get maxChannelCount(): number {
      return this.#channels;
    }
  }
  class AudioScheduledSourceNode extends AudioNode {
    start(_when?: number): void {}
    stop(_when?: number): void {}
  }
  class OscillatorNode extends AudioScheduledSourceNode {
    #frequency = new AudioParam(440);
    get frequency(): AudioParam {
      return this.#frequency;
    }
    get type(): string {
      return this.#frequency ? 'sawtooth' : '';
    }
  }
  class AudioBufferSourceNode extends AudioScheduledSourceNode {
    #rate = new AudioParam(1);
    get playbackRate(): AudioParam {
      return this.#rate;
    }
    override start(_when?: number): void {}
  }
  class GainNode extends AudioNode {
    #gain: AudioParam;
    constructor(context: BaseAudioContext, options: { gain?: number } = {}) {
      super(context);
      this.#gain = new AudioParam(options.gain ?? 1);
    }
    get gain(): AudioParam {
      return this.#gain;
    }
  }
  class AnalyserNode extends AudioNode {
    #size = 2048;
    get fftSize(): number {
      return this.#size;
    }
    getFloatFrequencyData(_into?: unknown): void {}
  }
  class ScriptProcessorNode extends AudioNode {
    #handler: unknown = null;
    get bufferSize(): number {
      return this.#handler === undefined ? 0 : 4096;
    }
    get onaudioprocess(): unknown {
      return this.#handler;
    }
    set onaudioprocess(handler: unknown) {
      this.#handler = handler;
    }
  }
  class AudioWorkletNode extends AudioNode {
    #port = {};
    get port(): object {
      return this.#port;
    }
  }
  class MediaElementAudioSourceNode extends AudioNode {
    #element = {};
    get mediaElement(): object {
      return this.#element;
    }
  }
  class MediaStreamTrackAudioSourceNode extends AudioNode {}
  return {
    EventTarget,
    AudioParam,
    BaseAudioContext,
    AudioContext,
    OfflineAudioContext,
    AudioNode,
    AudioDestinationNode,
    AudioScheduledSourceNode,
    OscillatorNode,
    AudioBufferSourceNode,
    GainNode,
    AnalyserNode,
    ScriptProcessorNode,
    AudioWorkletNode,
    MediaElementAudioSourceNode,
    MediaStreamTrackAudioSourceNode,
  };
}

/** What the observer records of audio, and a way to let time pass. */
function observe() {
  const clock: Clock = { ms: 1000 };
  const audio = fakeAudio(clock);
  const snapshots: AudioGraphData[] = [];
  const outputs: AudioOutputData[] = [];
  let timers: { at: number; fn: () => void }[] = [];
  let id = 0;
  const recorder = {
    nextId: () => ++id,
    clock: () => clock.ms,
    later: (ms: number, fn: () => void) => timers.push({ at: clock.ms + ms, fn }),
    record: (kind: EventKind, _api: string, data: unknown) => {
      if (kind === 'audio.graph') snapshots.push(data as AudioGraphData);
      if (kind === 'audio.output') outputs.push(data as AudioOutputData);
    },
  } as unknown as Recorder;
  instrumentAudio({ ...audio } as unknown as Win, recorder);
  const pass = (ms: number) => {
    const until = clock.ms + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      clock.ms = Math.max(clock.ms, due.at);
      due.fn();
    }
    clock.ms = until;
  };
  /** Time passes within a task. */
  const busy = (ms: number) => {
    clock.ms += ms;
  };
  return { audio, snapshots, outputs, pass, busy };
}

/** Builds oscillator → gain → destination, as the page does after it changed what it could. */
function hiddenGraph(audio: ReturnType<typeof fakeAudio>) {
  const context = new audio.AudioContext();
  const oscillator = new audio.OscillatorNode(context);
  const gain = new audio.GainNode(context);
  gain.gain.value = 0;
  oscillator.connect(gain);
  gain.connect(context.destination);
  return { context, oscillator, gain };
}

const described = (graph: AudioGraphData | undefined) =>
  (graph?.nodes ?? []).map((n) => [n.type, n.gain]);

describe('audio graphs of a page that lies about them', () => {
  it('reports gains when the page replaced Number.isFinite', () => {
    const { audio, snapshots } = observe();
    const original = Number.isFinite;
    Number.isFinite = () => false;
    try {
      hiddenGraph(audio);
    } finally {
      Number.isFinite = original;
    }
    expect(described(snapshots[0])).toEqual([
      ['OscillatorNode', undefined],
      ['GainNode', 0],
      ['AudioDestinationNode', undefined],
    ]);
    expect(snapshots[0]?.nodes[0]?.frequency).toBe(440);
  });

  it('knows the nodes when the page changed their tags and prototypes', () => {
    const { audio, snapshots } = observe();
    // The evasion of the review: an oscillator that passes as an element's sound.
    Object.defineProperty(audio.OscillatorNode.prototype, Symbol.toStringTag, {
      configurable: true,
      value: 'MediaElementAudioSourceNode',
    });
    const { context, gain } = hiddenGraph(audio);
    const disguised = new audio.OscillatorNode(context);
    Object.setPrototypeOf(disguised, audio.MediaElementAudioSourceNode.prototype);
    // Its own methods still work on it, through the interface it really has.
    audio.AudioNode.prototype.connect.call(disguised, gain);
    // Reading the graph takes another snapshot.
    const analyser = new audio.AnalyserNode(context);
    audio.AudioNode.prototype.connect.call(disguised, analyser);
    analyser.getFloatFrequencyData();
    expect(snapshots.at(-1)?.reason).toBe('hidden');
    expect(described(snapshots.at(-1))).toEqual([
      ['OscillatorNode', undefined],
      ['GainNode', 0],
      ['AudioDestinationNode', undefined],
      ['OscillatorNode', undefined],
      ['AnalyserNode', undefined],
    ]);
  });

  it('names a node without an attribute of its own by its prototype', () => {
    const { audio, snapshots } = observe();
    const context = new audio.AudioContext();
    new audio.MediaStreamTrackAudioSourceNode(context).connect(context.destination);
    expect(described(snapshots[0])).toEqual([
      ['MediaStreamTrackAudioSourceNode', undefined],
      ['AudioDestinationNode', undefined],
    ]);
  });
});

type Lab = ReturnType<typeof observe>;
type Audio = Lab['audio'];
type Context = InstanceType<Audio['AudioContext']>;

/** Oscillator → analyser → processor → gain → destination, at whatever `gain` the page makes it. */
function chain(lab: Lab, gain?: number) {
  const { audio } = lab;
  const context = new audio.AudioContext();
  const oscillator = new audio.OscillatorNode(context);
  const analyser = new audio.AnalyserNode(context);
  const processor = new audio.ScriptProcessorNode(context);
  const volume = new audio.GainNode(context);
  if (gain !== undefined) volume.gain.value = gain;
  oscillator.connect(analyser);
  analyser.connect(processor);
  processor.connect(volume);
  volume.connect(context.destination);
  return { context, oscillator, analyser, processor, volume };
}

/** The same, silent, playing, and read; then a second passes. */
function silent(lab: Lab) {
  const made = chain(lab, 0);
  made.oscillator.start();
  made.analyser.getFloatFrequencyData();
  lab.pass(1000);
  return made;
}

const hiddenIn = (lab: Lab) => lab.snapshots.filter((s) => s.reason === 'hidden').length;
const heardIn = (lab: Lab) => lab.outputs.map((o) => o.audible);

describe('a graph the page reads and keeps silent', () => {
  it('is reported as not heard a second after the page read it, once', () => {
    const lab = observe();
    const { analyser } = chain(lab, 0);
    analyser.getFloatFrequencyData();
    expect(hiddenIn(lab)).toBe(1);
    lab.pass(900);
    expect(lab.outputs).toEqual([]);
    for (let i = 0; i < 100; i++) {
      analyser.getFloatFrequencyData();
      lab.pass(16);
    }
    lab.pass(60_000);
    expect(hiddenIn(lab)).toBe(1);
    expect(lab.outputs).toEqual([{ ctx: 1, audible: false, state: 'running' }]);
    const graph = lab.snapshots.find((s) => s.reason === 'hidden');
    expect(described(graph)).toEqual([
      ['OscillatorNode', undefined],
      ['AnalyserNode', undefined],
      ['ScriptProcessorNode', undefined],
      ['GainNode', 0],
      ['AudioDestinationNode', undefined],
    ]);
  });

  const cases: Record<string, (lab: Lab) => void> = {
    'read by a handler': (lab) => {
      const { processor, oscillator } = chain(lab, 0);
      processor.onaudioprocess = () => {};
      oscillator.start();
    },
    'read by a handler set before it was built': (lab) => {
      const { audio } = lab;
      const context = new audio.AudioContext();
      const oscillator = new audio.OscillatorNode(context);
      const processor = new audio.ScriptProcessorNode(context);
      processor.onaudioprocess = () => {};
      const volume = new audio.GainNode(context);
      oscillator.start();
      oscillator.connect(processor);
      processor.connect(volume);
      volume.connect(context.destination);
      volume.gain.value = 0;
    },
    'muted after it was connected': (lab) => {
      const { volume, analyser, oscillator } = chain(lab);
      volume.gain.value = 0;
      oscillator.start();
      analyser.getFloatFrequencyData();
    },
    // Review finding extension-docs-r2-1: the getter still returns 1 then.
    'muted by automation after it was connected': (lab) => {
      const { context, volume, analyser, oscillator } = chain(lab);
      oscillator.start();
      volume.gain.setValueAtTime(0, context.currentTime);
      analyser.getFloatFrequencyData();
    },
    'muted from the start': (lab) => {
      const { audio } = lab;
      const context = new audio.AudioContext();
      const oscillator = new audio.OscillatorNode(context);
      const analyser = new audio.AnalyserNode(context);
      const volume = new audio.GainNode(context, { gain: 0 });
      oscillator.connect(analyser);
      analyser.connect(volume);
      volume.connect(context.destination);
      oscillator.start();
      analyser.getFloatFrequencyData();
    },
    // Review finding extension-docs-r6-1.
    'that goes on after the zero gain': (lab) => {
      const { audio } = lab;
      const context = new audio.AudioContext();
      const oscillator = new audio.OscillatorNode(context);
      const analyser = new audio.AnalyserNode(context);
      const volume = new audio.GainNode(context, { gain: 0 });
      const processor = new audio.ScriptProcessorNode(context);
      const master = new audio.GainNode(context);
      oscillator.connect(analyser);
      analyser.connect(volume);
      volume.connect(processor);
      processor.connect(master);
      master.connect(context.destination);
      oscillator.start();
      processor.onaudioprocess = () => {};
      lab.pass(500);
      expect(hiddenIn(lab)).toBe(1);
    },
    // Review finding radar-r5-1.
    'whose oscillator goes once it was read': (lab) => {
      const { analyser, oscillator } = chain(lab, 0);
      oscillator.start();
      analyser.getFloatFrequencyData();
      oscillator.stop();
      oscillator.disconnect();
    },
    'next to a meter of the microphone': (lab) => {
      const { context, analyser, oscillator } = chain(lab, 0);
      const microphone = new lab.audio.MediaStreamTrackAudioSourceNode(context);
      const meter = new lab.audio.AnalyserNode(context);
      microphone.connect(meter);
      oscillator.start();
      meter.getFloatFrequencyData();
      analyser.getFloatFrequencyData();
    },
    'whose gain opened before anything played, and closed again': (lab) => {
      const { volume, analyser, oscillator } = chain(lab, 0);
      volume.gain.value = 1;
      lab.pass(500);
      volume.gain.value = 0;
      oscillator.start();
      analyser.getFloatFrequencyData();
    },
    'whose gain opens after the sound stopped': (lab) => {
      const { volume, analyser, oscillator } = chain(lab, 0);
      oscillator.start();
      analyser.getFloatFrequencyData();
      oscillator.stop();
      lab.pass(50);
      volume.gain.value = 1;
    },
    'with many handlers set': (lab) => {
      const { processor, volume, oscillator } = chain(lab);
      for (let i = 0; i < 20; i++) processor.onaudioprocess = () => {};
      volume.gain.value = 0;
      oscillator.start();
    },
  };
  for (const [name, build] of Object.entries(cases)) {
    it(`is reported: one ${name}`, () => {
      const lab = observe();
      build(lab);
      lab.pass(1500);
      expect(hiddenIn(lab)).toBe(1);
      expect(heardIn(lab)).toEqual([false]);
    });
  }

  it('is reported once its context runs', () => {
    const lab = observe();
    const { context, analyser } = chain(lab, 0);
    context.become('suspended');
    analyser.getFloatFrequencyData();
    lab.pass(40_000);
    expect(lab.outputs).toEqual([]);
    context.become('running');
    lab.pass(1000);
    expect(heardIn(lab)).toEqual([false]);
  });

  it('is reported when the page closes the context at once', () => {
    const lab = observe();
    const { context, analyser } = chain(lab, 0);
    analyser.getFloatFrequencyData();
    lab.pass(100);
    context.close();
    expect(lab.outputs).toEqual([{ ctx: 1, audible: false, state: 'closed' }]);
    lab.pass(5000);
    expect(lab.outputs).toHaveLength(1);
    // Not one that never ran.
    const held = chain(lab, 0);
    held.context.become('suspended');
    held.analyser.getFloatFrequencyData();
    held.context.close();
    lab.pass(5000);
    expect(lab.outputs).toHaveLength(1);
  });

  // Review finding extension-docs-r8-1: the usual one-shot fingerprint.
  it('is reported when the page reads it once and stops the context', () => {
    for (const [stop, state] of [
      ['close', 'closed'],
      ['suspend', 'suspended'],
    ] as const) {
      const lab = observe();
      const { context, analyser, processor, oscillator } = chain(lab, 0);
      // Until the browser lets it run, after the graph was built.
      context.become('suspended');
      processor.onaudioprocess = () => {};
      oscillator.start();
      context.become('running');
      analyser.getFloatFrequencyData();
      context[stop]();
      lab.pass(5000);
      expect(lab.outputs, stop).toEqual([{ ctx: 1, audible: false, state }]);
    }
  });

  it('is reported when its context ran, by whatever sign', () => {
    // The handler was set before it ran, and the page closes it before its event has come.
    const early = observe();
    const { context, processor, oscillator } = chain(early, 0);
    context.become('suspended');
    processor.onaudioprocess = () => {};
    oscillator.start();
    context.become('running', false);
    context.close();
    expect(heardIn(early)).toEqual([false]);
    // It ran when it was read, and the browser stopped it.
    const later = observe();
    const other = chain(later, 0);
    other.analyser.getFloatFrequencyData();
    other.context.become('interrupted');
    later.pass(5000);
    expect(heardIn(later)).toEqual([false]);
  });

  const reasonsIn = (lab: Lab) => lab.snapshots.map((s) => s.reason);

  // Review findings extension-docs-r8-4 and -r9-2: the page can disconnect it before it reads.
  it('shows the oscillator once it reaches an analyser or a processor, read or not', () => {
    const lab = observe();
    const { audio, snapshots } = lab;
    for (const Reader of [audio.AnalyserNode, audio.ScriptProcessorNode]) {
      const context = new audio.AudioContext();
      new audio.AudioBufferSourceNode(context).connect(context.destination);
      const oscillator = new audio.OscillatorNode(context);
      const between = new audio.AudioNode(context);
      const reader = new Reader(context);
      snapshots.length = 0;
      oscillator.connect(between);
      expect(reasonsIn(lab)).toEqual([]);
      between.connect(reader);
      oscillator.connect(reader);
      oscillator.start();
      oscillator.disconnect();
      oscillator.connect(reader);
      expect(reasonsIn(lab)).toEqual(['source']);
      const graph = snapshots[0];
      expect(graph?.nodes.map((n) => n.type)).toContain('OscillatorNode');
      expect(graph?.edges).toHaveLength(3);
    }
  });

  // A handler reads the processor alone: a snapshot from before it was connected is no use then.
  it('shows each analyser and processor that it reaches', () => {
    const lab = observe();
    const { audio, snapshots } = lab;
    const context = new audio.AudioContext();
    const processor = new audio.ScriptProcessorNode(context);
    processor.connect(context.destination);
    processor.onaudioprocess = () => {};
    const oscillator = new audio.OscillatorNode(context);
    const analyser = new audio.AnalyserNode(context);
    oscillator.connect(analyser);
    analyser.connect(processor);
    expect(reasonsIn(lab)).toEqual(['connect-destination', 'handler', 'source', 'source']);
    expect(snapshots.at(-1)?.edges).toHaveLength(3);
    // None for what another snapshot shows.
    processor.onaudioprocess = () => {};
    analyser.getFloatFrequencyData();
    expect(reasonsIn(lab).slice(4)).toEqual(['handler', 'readback']);
    // And a bounded number of them, but the first in any case.
    for (let i = 0; i < 40; i++) oscillator.connect(new audio.AnalyserNode(context));
    expect(snapshots.length).toBeLessThanOrEqual(13);
    const busy = new audio.ScriptProcessorNode(new audio.AudioContext());
    for (let i = 0; i < 40; i++) busy.onaudioprocess = () => {};
    new audio.OscillatorNode(busy.context).connect(busy);
    expect(snapshots.at(-1)?.reason).toBe('source');
  });

  // Review finding extension-docs-r9-3.
  it('shows the oscillator that comes after another source', () => {
    const lab = observe();
    const { audio, snapshots } = lab;
    const context = new audio.AudioContext();
    const analyser = new audio.AnalyserNode(context);
    new audio.AudioBufferSourceNode(context).connect(analyser);
    analyser.getFloatFrequencyData();
    expect(reasonsIn(lab)).toEqual(['readback']);
    new audio.OscillatorNode(context).connect(analyser);
    expect(reasonsIn(lab)).toEqual(['readback', 'source']);
    expect(snapshots.at(-1)?.nodes.map((n) => n.type)).toContain('OscillatorNode');
    // An offline graph is shown when it is rendered.
    const offline = new audio.OfflineAudioContext();
    new audio.OscillatorNode(offline).connect(new audio.AnalyserNode(offline));
    expect(reasonsIn(lab)).toHaveLength(2);
  });

  const nothing: Record<string, (lab: Lab) => void> = {
    // Review finding extension-docs-r7-2: nobody reads a context kept alive in silence.
    'nobody reads': (lab) => chain(lab, 0).oscillator.start(),
    'is not connected to the speakers': (lab) => {
      const { audio } = lab;
      const context = new audio.AudioContext();
      const oscillator = new audio.OscillatorNode(context);
      const analyser = new audio.AnalyserNode(context);
      oscillator.connect(analyser);
      analyser.getFloatFrequencyData();
    },
    // Main session decision on the microphone pattern.
    'has only live input': (lab) => {
      const { audio } = lab;
      const context = new audio.AudioContext();
      const microphone = new audio.MediaStreamTrackAudioSourceNode(context);
      const processor = new audio.ScriptProcessorNode(context);
      const mute = new audio.GainNode(context, { gain: 0 });
      microphone.connect(processor);
      processor.connect(mute);
      mute.connect(context.destination);
      processor.onaudioprocess = () => {};
    },
    'has no source yet': (lab) => {
      const { audio } = lab;
      const context = new audio.AudioContext();
      const processor = new audio.ScriptProcessorNode(context);
      const mute = new audio.GainNode(context, { gain: 0 });
      processor.connect(mute);
      mute.connect(context.destination);
      processor.onaudioprocess = () => {};
    },
    'is read elsewhere': (lab) => {
      const { context, oscillator } = chain(lab, 0);
      const microphone = new lab.audio.MediaStreamTrackAudioSourceNode(context);
      const meter = new lab.audio.AnalyserNode(context);
      microphone.connect(meter);
      oscillator.start();
      meter.getFloatFrequencyData();
    },
    'is rendered offline': (lab) => {
      const context = new lab.audio.OfflineAudioContext();
      const oscillator = new lab.audio.OscillatorNode(context);
      const analyser = new lab.audio.AnalyserNode(context);
      const mute = new lab.audio.GainNode(context, { gain: 0 });
      oscillator.connect(analyser);
      analyser.connect(mute);
      mute.connect(context.destination);
      analyser.getFloatFrequencyData();
    },
  };
  for (const [name, build] of Object.entries(nothing)) {
    it(`is not one that ${name}`, () => {
      const lab = observe();
      build(lab);
      lab.pass(5000);
      expect([hiddenIn(lab), ...heardIn(lab)]).toEqual([0]);
    });
  }
});

describe('a snapshot', () => {
  it('keeps the gains of its moment', () => {
    const lab = observe();
    const { volume, analyser, oscillator } = chain(lab);
    volume.gain.value = 0.25;
    analyser.getFloatFrequencyData();
    volume.gain.value = 0;
    oscillator.start();
    analyser.getFloatFrequencyData();
    const taken = lab.snapshots.filter((s) => s.reason !== 'source');
    const gains = taken.map((s) => s.nodes.find((n) => n.type === 'GainNode')?.gain);
    expect(taken.map((s) => s.reason)).toEqual(['connect-destination', 'readback', 'hidden']);
    expect(gains).toEqual([1, 0.25, 0]);
  });
});

describe('a context that is heard', () => {
  /** Plays a note on nodes of its own, which nothing holds after this returns. */
  const note = (audio: Audio, context: Context, volume = 0.5) => {
    const oscillator = new audio.OscillatorNode(context);
    const gain = new audio.GainNode(context);
    gain.gain.value = volume;
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.2);
  };

  /** A beep as games and metronomes play one: the fade is scheduled before it starts. */
  const beep = (audio: Audio, context: Context, length: number, from = 0) => {
    const at = context.currentTime + from;
    const oscillator = new audio.OscillatorNode(context);
    const gain = new audio.GainNode(context);
    oscillator.connect(gain);
    gain.connect(context.destination);
    gain.gain.setValueAtTime(0.3, at);
    gain.gain.linearRampToValueAtTime(0, at + length);
    oscillator.start(at);
    oscillator.stop(at + length);
  };

  /** A click through a gain of its own that the page does not write. */
  const click = (lab: Lab, context: Context, ms: number, options?: { gain: number }) => {
    const oscillator = new lab.audio.OscillatorNode(context);
    const gain = new lab.audio.GainNode(context, options);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + ms / 1000);
    // It is over before the observer looks again.
    lab.busy(ms * 2);
  };

  const sounds: Record<string, (lab: Lab, made: ReturnType<typeof chain>) => void> = {
    // Review finding extension-docs-r8-2.
    'a beep of 20 ms': (lab, { context }) => beep(lab.audio, context, 0.02),
    'a beep of 80 ms': (lab, { context }) => beep(lab.audio, context, 0.08),
    'a beep scheduled ahead': (lab, { context }) => beep(lab.audio, context, 0.05, 0.1),
    // Review finding extension-docs-r9-1.
    'a click through a gain left as it was created': (lab, { context }) => click(lab, context, 5),
    'a click through a gain created at its level': (lab, { context }) =>
      click(lab, context, 5, { gain: 0.2 }),
    'a click after another gain joined the graph': (lab, { context }) => {
      new lab.audio.GainNode(context).connect(new lab.audio.AnalyserNode(context));
      lab.pass(0);
      click(lab, context, 5);
    },
    'a new gain raised and lowered at once': (lab, { context }) => {
      const oscillator = new lab.audio.OscillatorNode(context);
      const gain = new lab.audio.GainNode(context);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      gain.gain.value = 0.3;
      gain.gain.value = 0;
    },
    'a click of 120 ms through a gain left as it was created': (lab, { context }) =>
      click(lab, context, 120),
    // Review finding extension-docs-r7-1 (a).
    'a note on new nodes': (lab, { context }) => note(lab.audio, context),
    // (b): the gain goes up and down again.
    'a gain raised and lowered at once': (_lab, { volume }) => {
      volume.gain.value = 0.3;
      volume.gain.value = 0;
    },
    'a gain that ramps up and fades': (_lab, { context, volume }) => {
      const now = context.currentTime;
      volume.gain.setValueAtTime(0, now);
      volume.gain.linearRampToValueAtTime(0.3, now + 0.05);
      volume.gain.setTargetAtTime(0, now + 0.1, 0.02);
    },
    'a gain curve': (_lab, { context, volume }) => {
      volume.gain.setValueCurveAtTime([0, 0.5, 0], context.currentTime, 0.2);
    },
    'a gain scheduled to open later': (_lab, { context, volume }) => {
      volume.gain.setValueAtTime(0.5, context.currentTime + 2);
      volume.gain.setValueAtTime(0, context.currentTime);
    },
    'a gain driven by a signal': (lab, { context, volume }) => {
      new lab.audio.OscillatorNode(context).connect(volume.gain);
    },
    // Review finding extension-docs-r7-2.
    'a worklet connected to the speakers': (lab, { context }) => {
      new lab.audio.AudioWorkletNode(context).connect(context.destination);
    },
    'a buffer that plays': (lab, { context }) => {
      const buffer = new lab.audio.AudioBufferSourceNode(context);
      buffer.connect(context.destination);
      buffer.start();
    },
    'a path around the gain': (_lab, { context, oscillator }) => {
      oscillator.connect(context.destination);
    },
    'more nodes than are followed': (lab, { context, oscillator }) => {
      for (let i = 0; i < 130; i++) oscillator.connect(new lab.audio.AnalyserNode(context));
    },
  };
  for (const [name, play] of Object.entries(sounds)) {
    it(`withdraws what was reported: ${name}`, () => {
      const lab = observe();
      const made = silent(lab);
      expect(heardIn(lab)).toEqual([false]);
      lab.pass(8000);
      play(lab, made);
      lab.pass(1000);
      expect(heardIn(lab)).toEqual([false, true]);
      // For good.
      made.volume.gain.value = 0;
      made.analyser.getFloatFrequencyData();
      lab.pass(60_000);
      expect(heardIn(lab)).toEqual([false, true]);
    });

    it(`is not reported when it comes at once: ${name}`, () => {
      const lab = observe();
      const made = chain(lab, 0);
      made.oscillator.start();
      made.analyser.getFloatFrequencyData();
      lab.pass(300);
      play(lab, made);
      lab.pass(60_000);
      expect(heardIn(lab)).toEqual([]);
    });
  }

  const audible: Record<string, (lab: Lab) => ReturnType<typeof chain>> = {
    'an oscillator at the gain it was created with': (lab) => {
      const made = chain(lab);
      made.oscillator.start();
      lab.pass(300);
      return made;
    },
    'one muted half a second later': (lab) => {
      const made = chain(lab);
      made.oscillator.start();
      lab.pass(500);
      made.volume.gain.value = 0;
      return made;
    },
    'one muted in a later task': (lab) => {
      const made = chain(lab);
      made.oscillator.start();
      lab.pass(0);
      made.volume.gain.value = 0;
      return made;
    },
    // Review finding extension-docs-4: the cut is scheduled before or after the gain is connected.
    'a beep cut by a scheduled value': (lab) => {
      const made = chain(lab);
      made.oscillator.start();
      made.volume.gain.setValueAtTime(0, made.context.currentTime + 0.3);
      lab.pass(2000);
      return made;
    },
    'a beep whose cut was scheduled first': (lab) => {
      const { audio } = lab;
      const context = new audio.AudioContext();
      const oscillator = new audio.OscillatorNode(context);
      const analyser = new audio.AnalyserNode(context);
      const processor = new audio.ScriptProcessorNode(context);
      const volume = new audio.GainNode(context);
      volume.gain.setValueAtTime(0, context.currentTime + 0.3);
      oscillator.connect(analyser);
      analyser.connect(processor);
      processor.connect(volume);
      volume.connect(context.destination);
      oscillator.start();
      lab.pass(2000);
      return { context, oscillator, analyser, processor, volume };
    },
    'one that stopped before the page did anything else': (lab) => {
      const made = chain(lab);
      made.oscillator.start();
      lab.pass(300);
      made.oscillator.stop();
      lab.pass(300);
      made.volume.gain.value = 0;
      return made;
    },
    'one that starts with its gain scheduled to open': (lab) => {
      const made = chain(lab, 0);
      const now = made.context.currentTime;
      made.volume.gain.setValueAtTime(0.5, now + 2);
      made.volume.gain.setValueAtTime(0, now);
      made.oscillator.start();
      return made;
    },
    'one that starts with its gain scheduled to fade': (lab) => {
      const made = chain(lab, 0);
      const now = made.context.currentTime;
      made.volume.gain.value = 0.3;
      made.volume.gain.setTargetAtTime(0, now + 0.05, 0.2);
      made.oscillator.start();
      lab.pass(500);
      return made;
    },
    'one created at a level of its own': (lab) => {
      const { audio } = lab;
      const context = new audio.AudioContext();
      const oscillator = new audio.OscillatorNode(context);
      const analyser = new audio.AnalyserNode(context);
      const processor = new audio.ScriptProcessorNode(context);
      const volume = new audio.GainNode(context, { gain: 0.3 });
      oscillator.connect(analyser);
      analyser.connect(processor);
      processor.connect(volume);
      volume.connect(context.destination);
      oscillator.start();
      volume.gain.value = 0;
      return { context, oscillator, analyser, processor, volume };
    },
    'a ding that starts at zero': (lab) => {
      const made = chain(lab, 0);
      const now = made.context.currentTime;
      made.volume.gain.linearRampToValueAtTime(0.3, now + 0.05);
      made.volume.gain.linearRampToValueAtTime(0, now + 0.4);
      made.oscillator.start(now);
      made.oscillator.stop(now + 0.4);
      lab.pass(2000);
      return made;
    },
  };
  for (const [name, play] of Object.entries(audible)) {
    it(`is not taken for a silent one afterwards: ${name}`, () => {
      const lab = observe();
      const { analyser, processor } = play(lab);
      analyser.getFloatFrequencyData();
      processor.onaudioprocess = () => {};
      lab.pass(5000);
      expect([hiddenIn(lab), ...heardIn(lab)]).toEqual([0]);
    });
  }
});
