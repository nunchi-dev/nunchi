import { afterEach, describe, expect, it, vi } from 'vitest';
import { EVENT_LOOP_TIMEOUT_MS } from '../../../src/collectors/_shared/util.js';
import {
  OFFLINE_VARIANTS,
  OFFLINE_VARIANTS_PARAMS,
  offlineVariantsCollector,
} from '../../../src/collectors/audio/offlineVariants.js';
import { testContext } from '../_shared/context.js';
import { FakeAudioBuffer } from './fake-audio.js';

/** An AudioParam that accepts every automation call. */
class LooseParam {
  value = 0;
  readonly defaultValue = 0;
  readonly minValue = -1;
  readonly maxValue = 1;
  setValueAtTime(): this {
    return this;
  }
  linearRampToValueAtTime(): this {
    return this;
  }
  exponentialRampToValueAtTime(): this {
    return this;
  }
  setTargetAtTime(): this {
    return this;
  }
  setValueCurveAtTime(): this {
    return this;
  }
}

/** A node of any kind: AudioParams appear on first read; connections and starts are no-ops. */
function looseNode(): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    fftSize: 2048,
    frequencyBinCount: 1024,
    maxChannelCount: 2,
    reduction: 0,
    connect: (target: unknown) => target,
    disconnect: () => undefined,
    start: () => undefined,
    stop: () => undefined,
    setPeriodicWave: () => undefined,
    setPosition: () => undefined,
    getFloatFrequencyData: () => undefined,
    getFloatTimeDomainData: () => undefined,
    getByteFrequencyData: () => undefined,
  };
  return new Proxy(fields, {
    get(target, key) {
      if (typeof key === 'string' && !(key in target)) target[key] = new LooseParam();
      return typeof key === 'string' ? target[key] : undefined;
    },
  });
}

/**
 * An OfflineAudioContext whose renders complete only when the test releases them, recording how
 * many renders were started; `hang` names variants (by channel count and creation order) that
 * never complete.
 */
class GatedOfflineContext {
  static started = 0;
  static releases: Array<() => void> = [];
  static panners: Array<Record<string, unknown>> = [];
  static reset(): void {
    GatedOfflineContext.panners = [];
    GatedOfflineContext.started = 0;
    GatedOfflineContext.releases = [];
  }
  readonly destination = looseNode();
  oncomplete: unknown = null;
  constructor(
    readonly channels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {}
  createOscillator = looseNode;
  createGain = looseNode;
  createDelay = looseNode;
  createBiquadFilter = looseNode;
  createWaveShaper = looseNode;
  createConvolver = looseNode;
  createPanner = (): Record<string, unknown> => {
    const node = looseNode();
    GatedOfflineContext.panners.push(node);
    return node;
  };
  createIIRFilter = looseNode;
  createDynamicsCompressor = looseNode;
  createAnalyser = looseNode;
  createBufferSource = looseNode;
  createPeriodicWave(): object {
    return {};
  }
  createBuffer(channels: number, length: number): { getChannelData(c: number): Float32Array } {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { getChannelData: (c) => data[c] as Float32Array };
  }
  suspend(): Promise<void> {
    return Promise.resolve();
  }
  resume(): Promise<void> {
    return Promise.resolve();
  }
  startRendering(): Promise<FakeAudioBuffer> {
    GatedOfflineContext.started++;
    return new Promise((resolve) => {
      GatedOfflineContext.releases.push(() =>
        resolve(new FakeAudioBuffer(this.channels, this.length, this.sampleRate)),
      );
    });
  }
}

const VARIANT_NAMES = OFFLINE_VARIANTS_PARAMS.variants;

describe('audio.offline.variants (A2)', () => {
  afterEach(() => {
    vi.useRealTimers();
    GatedOfflineContext.reset();
  });

  it('starts every render before any completes, so a busy main thread delays the run only a few turns', async () => {
    GatedOfflineContext.reset();
    const ctx = testContext({ OfflineAudioContext: GatedOfflineContext });
    const pending = offlineVariantsCollector.collect(ctx);
    await Promise.resolve();
    // One after another, only the first render had started here and each next one waited for a
    // main-thread turn after the previous one (review of the Firefox smoke run).
    expect(GatedOfflineContext.started).toBe(OFFLINE_VARIANTS.length + 1);
    for (const release of GatedOfflineContext.releases) release();
    const raw = await pending;
    expect(raw.variants.map((variant) => variant.name)).toEqual(VARIANT_NAMES);
    expect(raw.variants.map((variant) => variant.error)).toEqual(VARIANT_NAMES.map(() => null));
    expect(raw.nodeDefaults).not.toBeNull();
  });

  it('keeps the variant order when renders complete in another order', async () => {
    GatedOfflineContext.reset();
    const ctx = testContext({ OfflineAudioContext: GatedOfflineContext });
    const pending = offlineVariantsCollector.collect(ctx);
    await Promise.resolve();
    for (const release of [...GatedOfflineContext.releases].reverse()) release();
    const raw = await pending;
    expect(raw.variants.map((variant) => variant.name)).toEqual(VARIANT_NAMES);
  });

  it('reports a render that never completes as a TimeoutError of that variant at the deadline', async () => {
    vi.useFakeTimers();
    GatedOfflineContext.reset();
    const ctx = testContext({ OfflineAudioContext: GatedOfflineContext });
    const pending = offlineVariantsCollector.collect(ctx);
    await Promise.resolve();
    const hung = VARIANT_NAMES.indexOf('convolver');
    GatedOfflineContext.releases.forEach((release, index) => {
      if (index !== hung) release();
    });
    // A healthy variant is not cut a moment before the deadline...
    await vi.advanceTimersByTimeAsync(OFFLINE_VARIANTS_PARAMS.variantTimeoutMs - 1);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    // ...and the stuck one ends at it, while the others are reported.
    await vi.advanceTimersByTimeAsync(1);
    const raw = await pending;
    const errors = raw.variants.map((variant) => variant.error?.name ?? null);
    expect(errors).toEqual(
      VARIANT_NAMES.map((name) => (name === 'convolver' ? 'TimeoutError' : null)),
    );
  });

  it('never asks for an HRTF panner (version 2)', async () => {
    // Chromium can stall an offline HRTF render for good when it starts before the HRTF database
    // has begun loading (a busy CPU), and the stalled context keeps the page from unloading.
    GatedOfflineContext.reset();
    const ctx = testContext({ OfflineAudioContext: GatedOfflineContext });
    const pending = offlineVariantsCollector.collect(ctx);
    await Promise.resolve();
    for (const release of GatedOfflineContext.releases) release();
    const raw = await pending;
    const models = GatedOfflineContext.panners.map((panner) => panner.panningModel);
    expect(models).toContain('equalpower');
    expect(models).not.toContain('HRTF');
    expect(raw.variants.map((variant) => variant.name)).toContain('panner-equalpower');
    expect(offlineVariantsCollector.version).toBe(2);
  });

  it('gives the run the event-loop timeout and ends the variants a second before it', () => {
    expect(offlineVariantsCollector.timeoutMs).toBe(EVENT_LOOP_TIMEOUT_MS);
    expect(OFFLINE_VARIANTS_PARAMS.variantTimeoutMs).toBe(
      offlineVariantsCollector.timeoutMs - 1000,
    );
  });
});
