import { readProp } from '../../core/read.js';
import type { CollectContext } from '../../core/types.js';
import { emitBlob, float32LE, MEDIA_TYPE } from '../_shared/blob.js';
import { type JsValue, jsNumber } from '../_shared/jsvalue.js';
import { type ParamCollector, within } from '../_shared/util.js';
import { audioContextOf, closeContext } from './context.js';

/**
 * Registry `params` of audio.live.fft: the graph of AliExpress's fireyejs (plan §2.2), reproduced
 * for research only. The oscillator frequency is left at the spec default (440 Hz) as in the
 * original; the analyser keeps its default fftSize (2048, so 1024 bins).
 */
export const LIVE_FFT_PARAMS = Object.freeze({
  oscillator: { type: 'sawtooth' },
  analyser: { fftSize: 2048 },
  scriptProcessor: { bufferSize: 4096, inputChannels: 1, outputChannels: 1 },
  gain: 0,
  callbackTimeoutMs: 1000,
  resumeTimeoutMs: 300,
} as const);

/** Raw value of one run of audio.live.fft (catalog A5). */
export interface LiveFftRaw {
  /** No `onaudioprocess` within `callbackTimeoutMs` (fireyejs records "AcTimeOut"). */
  readonly timedOut: boolean;
  /** f32le blob of the 1024 `getFloatFrequencyData` bins (dB; may hold -Infinity). */
  readonly binsSha256: string | null;
  readonly binCount: number | null;
  /** Sum of the finite bins (jsvalue). */
  readonly finiteBinSum: JsValue;
  readonly nonFiniteBins: number | null;
  readonly sampleRate: JsValue;
  /** Seconds (jsvalue). */
  readonly baseLatency: JsValue;
  readonly outputLatency: JsValue;
  /** State read synchronously after construction; `running` only in Chromium (plan §4.5 A4). */
  readonly stateAtCreate: string | null;
  /** State when the bins were read (fireyejs records `baseLatency + "+" + state`). */
  readonly stateAtRead: string | null;
  /** Milliseconds from `start()` to the first `onaudioprocess` (jsvalue). */
  readonly firstCallbackMs: JsValue;
  /** State after teardown; anything but `closed` is a bug (Bluetooth multipoint regression). */
  readonly stateAfterClose: string | null;
}

/** Live contexts that a run opened and has not closed yet; `cleanup()` closes leftovers. */
const openContexts = new Set<AudioContext>();

const state = (audio: BaseAudioContext): string | null => {
  const value = readProp(audio, 'state');
  return typeof value === 'string' ? value : null;
};

interface Graph {
  readonly source: OscillatorNode;
  readonly analyser: AnalyserNode;
  readonly processor: ScriptProcessorNode;
  readonly gain: GainNode;
}

function buildGraph(audio: AudioContext): Graph {
  const { scriptProcessor } = LIVE_FFT_PARAMS;
  const source = audio.createOscillator();
  source.type = LIVE_FFT_PARAMS.oscillator.type;
  const analyser = audio.createAnalyser();
  analyser.fftSize = LIVE_FFT_PARAMS.analyser.fftSize;
  const processor = audio.createScriptProcessor(
    scriptProcessor.bufferSize,
    scriptProcessor.inputChannels,
    scriptProcessor.outputChannels,
  );
  const gain = audio.createGain();
  gain.gain.value = LIVE_FFT_PARAMS.gain;
  source.connect(analyser);
  analyser.connect(processor);
  processor.connect(gain);
  gain.connect(audio.destination);
  return { source, analyser, processor, gain };
}

/** Detaches the audio callback; a tampered setter must not stop the measurement or the teardown. */
function detachCallback(processor: ScriptProcessorNode): void {
  try {
    processor.onaudioprocess = null;
  } catch {
    // The callback stays attached until the node is disconnected and the context closed.
  }
}

/**
 * stop() → disconnect() → close(). Every step is guarded on its own, including the first, so that
 * teardown always reaches close() and always forgets the context.
 */
async function teardown(audio: AudioContext, graph: Graph | null): Promise<void> {
  try {
    if (graph) {
      detachCallback(graph.processor);
      try {
        graph.source.stop();
      } catch {
        // Not started yet.
      }
      for (const node of [graph.source, graph.analyser, graph.processor, graph.gain]) {
        try {
          node.disconnect();
        } catch {
          // Already disconnected.
        }
      }
    }
    await closeContext(audio);
  } finally {
    openContexts.delete(audio);
  }
}

async function measure(
  ctx: CollectContext,
  audio: AudioContext,
  graph: Graph,
): Promise<Omit<LiveFftRaw, 'stateAfterClose' | 'stateAtCreate'>> {
  const bins = new Float32Array(graph.analyser.frequencyBinCount);
  const started = ctx.env.now();
  const firstCallback = new Promise<number>((resolve) => {
    let read = false;
    graph.processor.onaudioprocess = () => {
      // Read once, even if the callback cannot be detached.
      if (read) return;
      read = true;
      detachCallback(graph.processor);
      graph.analyser.getFloatFrequencyData(bins);
      resolve(ctx.env.now() - started);
    };
  });
  graph.source.start(0);
  const firstCallbackMs = await within(
    firstCallback,
    LIVE_FFT_PARAMS.callbackTimeoutMs,
    null,
    ctx.signal,
  );
  const stateAtRead = state(audio);
  const common = {
    sampleRate: jsNumber(readProp(audio, 'sampleRate')),
    baseLatency: jsNumber(readProp(audio, 'baseLatency')),
    outputLatency: jsNumber(readProp(audio, 'outputLatency')),
    stateAtRead,
  };
  if (firstCallbackMs === null) {
    return {
      ...common,
      timedOut: true,
      binsSha256: null,
      binCount: null,
      finiteBinSum: null,
      nonFiniteBins: null,
      firstCallbackMs: null,
    };
  }
  let finiteBinSum = 0;
  let nonFiniteBins = 0;
  for (const value of bins) {
    if (Number.isFinite(value)) finiteBinSum += value;
    else nonFiniteBins++;
  }
  const blob = await emitBlob(ctx, MEDIA_TYPE.f32le, float32LE(bins));
  return {
    ...common,
    timedOut: false,
    binsSha256: blob.sha256,
    binCount: bins.length,
    finiteBinSum: jsNumber(finiteBinSum),
    nonFiniteBins,
    firstCallbackMs: jsNumber(firstCallbackMs),
  };
}

/**
 * AliExpress "silent audio" replica (plan §2.2, A5). Research tier only (T4) and only after user
 * activation. Unlike the original it reads the bins once, then stops, disconnects and closes the
 * context before returning, and a timeout or abort takes the same path.
 */
export const liveFftCollector: ParamCollector<LiveFftRaw> = {
  id: 'audio.live.fft',
  version: 1,
  tier: 'T4',
  stability: 'S',
  cost: 'medium',
  contexts: ['window'],
  requires: { userActivation: true },
  timeoutMs: 4000,
  repeat: 3,
  params: LIVE_FFT_PARAMS,
  supports: (env) => audioContextOf(env.global) !== null,
  async collect(ctx) {
    const Live = audioContextOf(ctx.env.global);
    if (!Live) throw new Error('AudioContext is not available');
    const audio = new Live();
    openContexts.add(audio);
    const stateAtCreate = state(audio);
    let graph: Graph | null = null;
    let measured: Omit<LiveFftRaw, 'stateAfterClose' | 'stateAtCreate'>;
    try {
      // Resume unless the context is known to run; an unreadable state counts as not running.
      if (stateAtCreate !== 'running') {
        await within(
          audio.resume().catch(() => undefined),
          LIVE_FFT_PARAMS.resumeTimeoutMs,
          undefined,
          ctx.signal,
        );
      }
      graph = buildGraph(audio);
      measured = await measure(ctx, audio, graph);
    } finally {
      await teardown(audio, graph);
    }
    return { ...measured, stateAtCreate, stateAfterClose: state(audio) };
  },
  async cleanup() {
    await Promise.all([...openContexts].map((audio) => teardown(audio, null)));
  },
};
