// Research mode (tier T4): a replica of the silent-audio fingerprint found on a large online
// marketplace in August 2026 (plan §2, docs/research/aliexpress-webaudio-2026.md). It rebuilds the
// published graph on a live AudioContext:
//
//   OscillatorNode (sawtooth, default 440 Hz) → AnalyserNode (default fftSize 2048, 1024 bins)
//     → ScriptProcessorNode(4096, 1, 1) → GainNode (gain 0) → destination
//
// and reads one frequency frame on the first audioprocess event, with a 1 s timeout. Unlike the
// original, it always stops the oscillator, disconnects every node and closes the context, also
// on errors and timeouts: the original's missing close() kept the OS audio session open and held
// Bluetooth multipoint headsets on the computer. It runs only after an explicit opt-in and a
// click, and nothing leaves the browser.

export interface ReplicaRun {
  /** One frame of getFloatFrequencyData in dB; null when no frame arrived in time. */
  readonly bins: Float32Array | null;
  /** SHA-256 over the bins joined by commas (the original's hash function is unpublished). */
  readonly hash: string | null;
  readonly sampleRate: number;
  readonly fftSize: number;
  readonly baseLatency: number | null;
  /** Context state right after creation (autoplay policy) and after cleanup. */
  readonly initialState: string;
  readonly finalState: string;
  /** Milliseconds from start to the first frame. */
  readonly firstFrameMs: number | null;
  readonly timedOut: boolean;
}

export interface ReplicaOptions {
  readonly createContext?: () => AudioContext;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly digest?: (text: string) => Promise<string>;
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function replicaSupported(scope: object = globalThis): boolean {
  const ctor: unknown = (scope as { AudioContext?: unknown }).AudioContext;
  return typeof ctor === 'function' && 'createScriptProcessor' in ctor.prototype;
}

export function isFirefox(userAgent: string): boolean {
  return /\bFirefox\/\d+/.test(userAgent) && !/\bSeamonkey\//.test(userAgent);
}

export async function runReplica(options: ReplicaOptions = {}): Promise<ReplicaRun> {
  const createContext = options.createContext ?? (() => new AudioContext());
  const timeoutMs = options.timeoutMs ?? 1000;
  const now = options.now ?? (() => performance.now());
  const digest = options.digest ?? sha256Hex;

  const context = createContext();
  const initialState = context.state;
  const nodes: AudioNode[] = [];
  let oscillator: OscillatorNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let fftSize = 0;
  let bins: Float32Array | null = null;
  let firstFrameMs: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = now();
  try {
    const osc = context.createOscillator();
    oscillator = osc;
    osc.type = 'sawtooth';
    const analyser = context.createAnalyser();
    fftSize = analyser.fftSize;
    const proc = context.createScriptProcessor(4096, 1, 1);
    processor = proc;
    const gain = context.createGain();
    gain.gain.value = 0;
    nodes.push(osc, analyser, proc, gain);
    osc.connect(analyser);
    analyser.connect(proc);
    proc.connect(gain);
    gain.connect(context.destination);

    bins = await new Promise<Float32Array | null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
      proc.onaudioprocess = () => {
        proc.onaudioprocess = null;
        const frame = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(frame);
        firstFrameMs = now() - started;
        resolve(frame);
      };
      osc.start(0);
      if (context.state === 'suspended') context.resume().catch(() => undefined);
    });
  } finally {
    clearTimeout(timer);
    if (processor) processor.onaudioprocess = null;
    try {
      oscillator?.stop();
    } catch {
      // Not started yet: nothing to stop.
    }
    for (const node of nodes) {
      try {
        node.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    try {
      await context.close();
    } catch {
      // Closing twice or on a broken context: the state below reports the outcome.
    }
  }
  const frame = bins as Float32Array | null;
  return {
    bins: frame,
    hash: frame ? await digest(Array.from(frame).join(',')) : null,
    sampleRate: context.sampleRate,
    fftSize,
    baseLatency: typeof context.baseLatency === 'number' ? context.baseLatency : null,
    initialState,
    finalState: context.state,
    firstFrameMs,
    timedOut: frame === null,
  };
}

/** Runs the replica several times in a row, one fresh context per run. */
export async function runReplicaSeries(
  count: number,
  options: ReplicaOptions = {},
  onRun?: (index: number) => void,
): Promise<ReplicaRun[]> {
  const runs: ReplicaRun[] = [];
  for (let i = 0; i < count; i++) {
    onRun?.(i);
    runs.push(await runReplica(options));
  }
  return runs;
}

/** Summary of a frame for the accessible chart description. */
export function summarizeFrame(
  bins: Float32Array,
  sampleRate: number,
  fftSize: number,
): { peakHz: number; minDb: number; maxDb: number } {
  let peak = -1;
  let max = Number.NEGATIVE_INFINITY;
  let min = Number.POSITIVE_INFINITY;
  bins.forEach((value, i) => {
    if (!Number.isFinite(value)) return;
    if (value > max) {
      max = value;
      peak = i;
    }
    if (value < min) min = value;
  });
  if (peak < 0) return { peakHz: 0, minDb: 0, maxDb: 0 };
  return { peakHz: (peak * sampleRate) / fftSize, minDb: min, maxDb: max };
}
