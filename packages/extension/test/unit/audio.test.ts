/**
 * What the observer reports of a Web Audio graph while the page lies about the objects in it
 * (review finding extension-docs-r4-1). A browser is not needed for that: the classes here refuse
 * receivers of another interface, as the browser's do, which is how the observer tells nodes apart.
 */

import { describe, expect, it } from 'vitest';
import type { AudioGraphData, EventKind } from '../../src/core/events.ts';
import type { Win } from '../../src/main-world/hooks.ts';
import { instrumentAudio } from '../../src/main-world/instrument/audio.ts';
import type { Recorder } from '../../src/main-world/recorder.ts';

function fakeAudio() {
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
    setValueAtTime(value: number): AudioParam {
      this.#value = value;
      return this;
    }
  }
  class BaseAudioContext extends EventTarget {
    #state = 'running';
    destination!: AudioNode;
    get state(): string {
      return this.#state;
    }
    get sampleRate(): number {
      return this.#state === '' ? 0 : 44100;
    }
    get currentTime(): number {
      return this.#state === '' ? -1 : 0;
    }
  }
  class AudioContext extends BaseAudioContext {
    close(): void {}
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
    disconnect(): void {}
  }
  class AudioDestinationNode extends AudioNode {
    #channels = 2;
    get maxChannelCount(): number {
      return this.#channels;
    }
  }
  class OscillatorNode extends AudioNode {
    #frequency = new AudioParam(440);
    get frequency(): AudioParam {
      return this.#frequency;
    }
    get type(): string {
      return this.#frequency ? 'sawtooth' : '';
    }
  }
  class GainNode extends AudioNode {
    #gain = new AudioParam(1);
    get gain(): AudioParam {
      return this.#gain;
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
    OscillatorNode,
    GainNode,
    MediaElementAudioSourceNode,
    MediaStreamTrackAudioSourceNode,
  };
}

/** The graph snapshots the observer records. */
function observe() {
  const audio = fakeAudio();
  const snapshots: AudioGraphData[] = [];
  let id = 0;
  const recorder = {
    nextId: () => ++id,
    clock: () => 1000,
    later: () => {},
    record: (kind: EventKind, _api: string, data: unknown) => {
      if (kind === 'audio.graph') snapshots.push(data as AudioGraphData);
    },
  } as unknown as Recorder;
  instrumentAudio({ ...audio } as unknown as Win, recorder);
  return { audio, snapshots };
}

/** Builds oscillator → gain → destination, as the page does after it changed what it could. */
function hiddenGraph(audio: ReturnType<typeof fakeAudio>) {
  const context = new audio.AudioContext();
  context.destination = new audio.AudioDestinationNode(context);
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
    gain.disconnect();
    expect(snapshots.at(-1)?.reason).toBe('disconnect-destination');
    expect(described(snapshots.at(-1))).toEqual([
      ['OscillatorNode', undefined],
      ['GainNode', 0],
      ['AudioDestinationNode', undefined],
      ['OscillatorNode', undefined],
    ]);
  });

  it('names a node without an attribute of its own by its prototype', () => {
    const { audio, snapshots } = observe();
    const context = new audio.AudioContext();
    context.destination = new audio.AudioDestinationNode(context);
    new audio.MediaStreamTrackAudioSourceNode(context).connect(context.destination);
    expect(described(snapshots[0])).toEqual([
      ['MediaStreamTrackAudioSourceNode', undefined],
      ['AudioDestinationNode', undefined],
    ]);
  });
});
