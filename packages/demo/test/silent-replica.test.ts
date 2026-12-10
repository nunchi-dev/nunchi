import { describe, expect, it } from 'vitest';
import {
  isFirefox,
  replicaSupported,
  runReplica,
  runReplicaSeries,
  sha256Hex,
  summarizeFrame,
} from '../src/audio/silent-replica.js';

// A scripted stand-in for AudioContext: records the graph and every cleanup call, so the tests can
// enforce what the original script got wrong (it never closed its context).

interface FakeOptions {
  readonly fireAudioProcess?: boolean;
  readonly failOn?: 'createScriptProcessor';
  readonly initialState?: AudioContextState;
}

class FakeNode {
  readonly connections: FakeNode[] = [];
  constructor(
    readonly kind: string,
    readonly log: string[],
  ) {}
  connect(target: FakeNode): FakeNode {
    this.connections.push(target);
    return target;
  }
  disconnect(): void {
    this.log.push(`${this.kind}.disconnect`);
  }
}

class FakeOscillator extends FakeNode {
  type: OscillatorType = 'sine';
  private started = false;
  constructor(
    log: string[],
    private readonly onStart: () => void,
  ) {
    super('oscillator', log);
  }
  start(): void {
    this.started = true;
    this.log.push('oscillator.start');
    this.onStart();
  }
  stop(): void {
    if (!this.started) throw new DOMException('not started', 'InvalidStateError');
    this.log.push('oscillator.stop');
  }
}

class FakeAnalyser extends FakeNode {
  readonly fftSize = 2048;
  readonly frequencyBinCount = 1024;
  getFloatFrequencyData(array: Float32Array): void {
    for (let i = 0; i < array.length; i++) array[i] = i === 9 ? -20 : -100 - (i % 7);
    this.log.push('analyser.read');
  }
}

class FakeProcessor extends FakeNode {
  onaudioprocess: ((event: AudioProcessingEvent) => void) | null = null;
}

class FakeGain extends FakeNode {
  readonly gain = { value: 1 };
}

function fakeContext(options: FakeOptions = {}) {
  const log: string[] = [];
  const nodes: FakeNode[] = [];
  let processor: FakeProcessor | undefined;
  const add = <T extends FakeNode>(node: T): T => {
    nodes.push(node);
    return node;
  };
  const context = {
    state: options.initialState ?? ('running' as AudioContextState),
    sampleRate: 48000,
    baseLatency: 0.01,
    destination: new FakeNode('destination', log),
    createOscillator: () =>
      add(
        new FakeOscillator(log, () => {
          if (options.fireAudioProcess === false) return;
          queueMicrotask(() => processor?.onaudioprocess?.({} as AudioProcessingEvent));
        }),
      ),
    createAnalyser: () => add(new FakeAnalyser('analyser', log)),
    createScriptProcessor: (bufferSize: number, inputs: number, outputs: number) => {
      if (options.failOn === 'createScriptProcessor')
        throw new DOMException('nope', 'NotSupportedError');
      log.push(`processor(${bufferSize},${inputs},${outputs})`);
      processor = add(new FakeProcessor('processor', log));
      return processor;
    },
    createGain: () => add(new FakeGain('gain', log)),
    resume: async () => {
      log.push('resume');
    },
    close: async () => {
      log.push('close');
      context.state = 'closed';
    },
  };
  return { context, log, nodes, create: () => context as unknown as AudioContext };
}

const digest = async (text: string) => `h${text.length}`;

describe('runReplica', () => {
  it('builds the published graph, reads one frame and closes everything', async () => {
    const fake = fakeContext();
    const run = await runReplica({ createContext: fake.create, digest, now: () => 0 });
    const [oscillator, analyser, processor, gain] = fake.nodes;
    expect((oscillator as FakeOscillator).type).toBe('sawtooth');
    expect((gain as FakeGain).gain.value).toBe(0);
    expect(oscillator?.connections).toEqual([analyser]);
    expect(analyser?.connections).toEqual([processor]);
    expect(processor?.connections).toEqual([gain]);
    expect(gain?.connections).toEqual([fake.context.destination]);
    expect(fake.log).toContain('processor(4096,1,1)');
    expect(run.bins).toHaveLength(1024);
    expect(run.timedOut).toBe(false);
    expect(run.hash).toMatch(/^h\d+$/);
    expect(run.finalState).toBe('closed');
    expect(run.fftSize).toBe(2048);
    expect(run.sampleRate).toBe(48000);
    // Cleanup order: stop the source, disconnect every node, then close the context.
    expect(fake.log.slice(-6)).toEqual([
      'oscillator.stop',
      'oscillator.disconnect',
      'analyser.disconnect',
      'processor.disconnect',
      'gain.disconnect',
      'close',
    ]);
    expect((processor as FakeProcessor).onaudioprocess).toBeNull();
  });

  it('closes the context when no frame arrives before the timeout', async () => {
    const fake = fakeContext({ fireAudioProcess: false });
    const run = await runReplica({ createContext: fake.create, digest, timeoutMs: 5 });
    expect(run).toMatchObject({ bins: null, hash: null, timedOut: true, finalState: 'closed' });
    expect(fake.log).toContain('close');
  });

  it('closes the context when building the graph fails', async () => {
    const fake = fakeContext({ failOn: 'createScriptProcessor' });
    await expect(runReplica({ createContext: fake.create, digest })).rejects.toThrow('nope');
    expect(fake.context.state).toBe('closed');
    expect(fake.log).not.toContain('oscillator.stop');
  });

  it('resumes a context that the autoplay policy suspended', async () => {
    const fake = fakeContext({ initialState: 'suspended' });
    const run = await runReplica({ createContext: fake.create, digest });
    expect(run.initialState).toBe('suspended');
    expect(fake.log).toContain('resume');
  });

  it('uses a fresh context per run and closes each one', async () => {
    const contexts: ReturnType<typeof fakeContext>[] = [];
    const seen: number[] = [];
    const runs = await runReplicaSeries(
      3,
      {
        createContext: () => {
          const fake = fakeContext();
          contexts.push(fake);
          return fake.create();
        },
        digest,
      },
      (i) => seen.push(i),
    );
    expect(runs).toHaveLength(3);
    expect(seen).toEqual([0, 1, 2]);
    expect(contexts.map((c) => c.context.state)).toEqual(['closed', 'closed', 'closed']);
  });
});

describe('helpers', () => {
  it('hashes with SHA-256', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('summarizes a frame, ignoring non-finite bins', () => {
    const bins = Float32Array.from([Number.NEGATIVE_INFINITY, -80, -20, -90]);
    expect(summarizeFrame(bins, 48000, 8)).toEqual({ peakHz: 12000, minDb: -90, maxDb: -20 });
    expect(summarizeFrame(Float32Array.from([Number.NEGATIVE_INFINITY]), 48000, 2)).toEqual({
      peakHz: 0,
      minDb: 0,
      maxDb: 0,
    });
  });

  it('detects Firefox and Web Audio support', () => {
    expect(
      isFirefox('Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0'),
    ).toBe(true);
    expect(
      isFirefox('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/143.0.0.0 Safari/537.36'),
    ).toBe(false);
    class AudioContext {
      createScriptProcessor() {}
    }
    expect(replicaSupported({ AudioContext })).toBe(true);
    expect(replicaSupported({})).toBe(false);
  });
});
