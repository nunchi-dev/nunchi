/**
 * Minimal Web Audio fakes for unit tests: they record the graph and the teardown order, and render
 * a deterministic buffer. Real engines are covered by the Playwright tests (test/browser/audio).
 */

export class FakeParam {
  value: number;
  readonly defaultValue: number;
  readonly minValue = -3.4028234663852886e38;
  readonly maxValue = 3.4028234663852886e38;
  constructor(value: number) {
    this.value = value;
    this.defaultValue = value;
  }
}

export class FakeNode {
  readonly connections: FakeNode[] = [];
  constructor(
    readonly kind: string,
    protected readonly log: string[],
  ) {}
  connect(node: FakeNode): FakeNode {
    this.connections.push(node);
    this.log.push(`connect:${this.kind}->${node.kind}`);
    return node;
  }
  disconnect(): void {
    this.connections.length = 0;
    this.log.push(`disconnect:${this.kind}`);
  }
}

export class FakeOscillator extends FakeNode {
  type = 'sine';
  readonly frequency = new FakeParam(440);
  readonly detune = new FakeParam(0);
  started = false;
  onStart: (() => void) | null = null;
  start(): void {
    this.started = true;
    this.log.push('start');
    this.onStart?.();
  }
  stop(): void {
    if (!this.started) throw new DOMException('not started', 'InvalidStateError');
    this.log.push('stop');
  }
}

export class FakeCompressor extends FakeNode {
  readonly threshold = new FakeParam(-24);
  readonly knee = new FakeParam(30);
  readonly ratio = new FakeParam(12);
  readonly attack = new FakeParam(0.003);
  readonly release = new FakeParam(0.25);
  reduction = -4.25;
}

export class FakeAnalyser extends FakeNode {
  fftSize = 2048;
  /** How often the bins were read. */
  reads = 0;
  get frequencyBinCount(): number {
    return this.fftSize / 2;
  }
  getFloatFrequencyData(target: Float32Array): void {
    this.reads++;
    for (let i = 0; i < target.length; i++) target[i] = i === 0 ? Number.NEGATIVE_INFINITY : -i;
  }
}

export class FakeScriptProcessor extends FakeNode {
  #handler: (() => void) | null = null;
  /** A tampered setter: throws on every assignment, or only when the callback is cleared. */
  throwingSetter: 'always' | 'null' | null = null;
  get onaudioprocess(): (() => void) | null {
    return this.#handler;
  }
  set onaudioprocess(value: (() => void) | null) {
    if (this.throwingSetter === 'always' || (this.throwingSetter === 'null' && value === null)) {
      throw new Error('tampered setter');
    }
    this.#handler = value;
  }
}

export class FakeGain extends FakeNode {
  readonly gain = new FakeParam(1);
}

class FakeDestination extends FakeNode {
  constructor(
    log: string[],
    readonly maxChannelCount: number,
  ) {
    super('destination', log);
  }
}

/** Deterministic sample at index `i`, shared by the fakes and the assertions. */
export const sampleAt = (i: number): number => Math.fround(Math.sin(i * 0.01) * 0.5);

export class FakeAudioBuffer {
  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {}
  getChannelData(channel: number): Float32Array {
    return Float32Array.from({ length: this.length }, (_, i) => sampleAt(i + channel));
  }
}

export class FakeOfflineAudioContext {
  static last: FakeOfflineAudioContext | null = null;
  readonly log: string[] = [];
  readonly nodes: FakeNode[] = [];
  readonly destination: FakeDestination;
  state = 'suspended';
  oncomplete: ((event: { renderedBuffer: FakeAudioBuffer }) => void) | null = null;

  constructor(
    readonly channels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.destination = new FakeDestination(this.log, channels);
    FakeOfflineAudioContext.last = this;
  }

  #add<T extends FakeNode>(node: T): T {
    this.nodes.push(node);
    return node;
  }

  createOscillator(): FakeOscillator {
    return this.#add(new FakeOscillator('oscillator', this.log));
  }
  createDynamicsCompressor(): FakeCompressor {
    return this.#add(new FakeCompressor('compressor', this.log));
  }
  startRendering(): Promise<FakeAudioBuffer> {
    this.state = 'running';
    return Promise.resolve(new FakeAudioBuffer(this.channels, this.length, this.sampleRate));
  }
}

export interface LiveOptions {
  readonly state?: string;
  /** Fire `onaudioprocess` this many ms after `start()`; `null` never fires it. */
  readonly callbackAfterMs?: number | null;
  /** How many times the callback fires (a real ScriptProcessorNode keeps firing). */
  readonly callbackRepeats?: number;
  readonly throwingBaseLatency?: boolean;
  /** The `state` getter throws, as a tampered `BaseAudioContext.prototype.state` would. */
  readonly throwingState?: boolean;
  readonly throwingProcessorSetter?: 'always' | 'null';
  /** `close()` returns a promise that never settles. */
  readonly hangingClose?: boolean;
  readonly failOn?: 'createScriptProcessor';
}

/** A live context. `instances` lets tests check that every context ended `closed`. */
export function fakeAudioContextClass(options: LiveOptions = {}) {
  const instances: FakeAudioContext[] = [];
  class FakeAudioContext {
    readonly log: string[] = [];
    readonly destination: FakeDestination;
    /** The state behind the (possibly tampered) `state` getter. */
    realState = options.state ?? 'suspended';
    closeCalls = 0;
    readonly sampleRate = 48000;
    readonly outputLatency = 0.032;
    readonly sinkId = '';
    processor: FakeScriptProcessor | null = null;
    /** Every node created, in order. */
    readonly nodes: FakeNode[] = [];

    constructor() {
      this.destination = new FakeDestination(this.log, 2);
      instances.push(this);
    }
    get state(): string {
      if (options.throwingState) throw new Error('tampered state getter');
      return this.realState;
    }
    get baseLatency(): number {
      if (options.throwingBaseLatency) throw new Error('tampered getter');
      return 0.01;
    }
    resume(): Promise<void> {
      this.realState = 'running';
      return Promise.resolve();
    }
    close(): Promise<void> {
      this.log.push('close');
      this.closeCalls++;
      this.realState = 'closed';
      return options.hangingClose ? new Promise(() => undefined) : Promise.resolve();
    }
    createOscillator(): FakeOscillator {
      const oscillator = new FakeOscillator('oscillator', this.log);
      this.nodes.push(oscillator);
      oscillator.onStart = () => {
        const delay = options.callbackAfterMs === undefined ? 1 : options.callbackAfterMs;
        if (delay === null) return;
        for (let i = 1; i <= (options.callbackRepeats ?? 1); i++) {
          setTimeout(() => this.processor?.onaudioprocess?.(), delay * i);
        }
      };
      return oscillator;
    }
    createAnalyser(): FakeAnalyser {
      const analyser = new FakeAnalyser('analyser', this.log);
      this.nodes.push(analyser);
      return analyser;
    }
    createScriptProcessor(
      bufferSize: number,
      inputs: number,
      outputs: number,
    ): FakeScriptProcessor {
      if (options.failOn === 'createScriptProcessor') {
        throw new DOMException('nope', 'NotSupportedError');
      }
      this.log.push(`processor(${bufferSize},${inputs},${outputs})`);
      this.processor = new FakeScriptProcessor('processor', this.log);
      this.processor.throwingSetter = options.throwingProcessorSetter ?? null;
      this.nodes.push(this.processor);
      return this.processor;
    }
    createGain(): FakeGain {
      const gain = new FakeGain('gain', this.log);
      this.nodes.push(gain);
      return gain;
    }
    setSinkId(): Promise<void> {
      return Promise.resolve();
    }
  }
  return { FakeAudioContext, instances };
}
