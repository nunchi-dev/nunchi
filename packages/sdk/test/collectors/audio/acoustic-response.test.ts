import { describe, expect, it } from 'vitest';
import {
  ACOUSTIC_RESPONSE_GRANT,
  ACOUSTIC_RESPONSE_PARAMS,
  acousticResponseCollector,
  bandBins,
  bandPowers,
  sweepSamples,
  toDb,
} from '../../../src/collectors/audio/acoustic-response.js';
import { skipReason } from '../../../src/core/runner.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

interface Log {
  events: string[];
  connections: Array<[string, string]>;
  constraints: unknown;
}

/** A live context whose analyser hears -100 dB of room, and -40 dB once the sweep started. */
function fakeBrowser(
  log: Log,
  options: { stuck?: boolean; hidden?: boolean; hideOnSweep?: boolean } = {},
) {
  const document = { hidden: options.hidden === true };
  let playing = false;
  const node = (name: string, extra: object = {}) => ({
    name,
    connect: (to: { name: string }) => log.connections.push([name, to.name]),
    disconnect: () => log.events.push(`disconnect ${name}`),
    ...extra,
  });
  class FakeAudioContext {
    state = 'suspended';
    sampleRate = 48_000;
    baseLatency = 0.01;
    outputLatency = 0.02;
    destination = { name: 'destination' };
    async resume() {
      if (!options.stuck) this.state = 'running';
    }
    async close() {
      this.state = 'closed';
      log.events.push('close');
    }
    createMediaStreamSource() {
      return node('microphone');
    }
    createAnalyser() {
      return node('analyser', {
        fftSize: 0,
        smoothingTimeConstant: 1,
        frequencyBinCount: 2048,
        getFloatFrequencyData: (bins: Float32Array) => bins.fill(playing ? -40 : -100),
      });
    }
    createBuffer(_channels: number, length: number) {
      return { length, copyToChannel: () => log.events.push(`buffer ${length}`) };
    }
    createBufferSource() {
      return node('sweep', {
        buffer: null,
        start: () => {
          playing = true;
          if (options.hideOnSweep) document.hidden = true;
          log.events.push('start');
        },
        stop: () => log.events.push('stop'),
      });
    }
    createGain() {
      return node('gain', { gain: { value: 1 } });
    }
  }
  const track = {
    getSettings: () => ({ echoCancellation: false, autoGainControl: true, deviceId: 'x' }),
    stop: () => log.events.push('track stop'),
  };
  return {
    AudioContext: FakeAudioContext,
    document,
    navigator: {
      mediaDevices: {
        getUserMedia: async (constraints: unknown) => {
          log.constraints = constraints;
          return { getTracks: () => [track], getAudioTracks: () => [track] };
        },
      },
    },
  };
}

const fresh = (): Log => ({ events: [], connections: [], constraints: null });

describe('audio.acoustic-response', () => {
  it('runs only in research mode, after a gesture, with both grants', () => {
    const base = {
      env: fakeEnvironment(fakeBrowser(fresh()), { userActivation: true }),
      context: 'window' as const,
      consentTier: 'T4' as const,
      grantedPermissions: ['microphone', ACOUSTIC_RESPONSE_GRANT],
      consentCall: true,
    };
    expect(skipReason(acousticResponseCollector, { ...base, consentTier: 'T3' })).toBe('consent');
    // Outside collectAfterConsent, or called when the click no longer counts, it is not the
    // consent click.
    expect(skipReason(acousticResponseCollector, { ...base, consentCall: false })).toBe(
      'user-activation',
    );
    expect(skipReason(acousticResponseCollector, { ...base, transientActivation: false })).toBe(
      'user-activation',
    );
    expect(
      skipReason(acousticResponseCollector, { ...base, transientActivation: true }),
    ).toBeNull();
    expect(
      skipReason(acousticResponseCollector, { ...base, grantedPermissions: ['microphone'] }),
    ).toBe('permission');
    const noGesture = fakeEnvironment(fakeBrowser(fresh()), { userActivation: false });
    expect(skipReason(acousticResponseCollector, { ...base, env: noGesture })).toBe(
      'user-activation',
    );
    expect(skipReason(acousticResponseCollector, base)).toBeNull();
  });

  it('measures the room, then the sweep, and keeps band levels only', async () => {
    const log = fresh();
    const raw = await acousticResponseCollector.collect(
      fakeContext(fakeBrowser(log), { tickMs: 50 }),
    );
    expect(log.constraints).toEqual({ audio: ACOUSTIC_RESPONSE_PARAMS.constraints, video: false });
    const bands = ACOUSTIC_RESPONSE_PARAMS.bandsHz.length;
    expect(raw.noiseDb).toHaveLength(bands);
    expect(raw.responseDb).toHaveLength(bands);
    for (const db of raw.noiseDb) expect(db).toBeCloseTo(-100);
    for (const db of raw.responseDb) expect(db).toBeCloseTo(-40);
    expect(raw.noiseFrames).toBeGreaterThan(0);
    expect(raw.sweepFrames).toBeGreaterThan(0);
    expect(raw.processing).toEqual({
      autoGainControl: true,
      echoCancellation: false,
      noiseSuppression: null,
    });
    expect(raw).toMatchObject({ sampleRate: 48_000, baseLatency: 0.01, stateAfterClose: 'closed' });
    // The microphone feeds the analyser only; only the sweep reaches the speakers.
    expect(log.connections).toEqual([
      ['microphone', 'analyser'],
      ['sweep', 'gain'],
      ['gain', 'destination'],
    ]);
    expect(log.events).toContain('buffer 48000');
    expect(log.events).toContain('track stop');
    expect(log.events).toContain('close');
    expect(Object.keys(raw).sort()).toEqual([
      'baseLatency',
      'noiseDb',
      'noiseFrames',
      'outputLatency',
      'processing',
      'responseDb',
      'sampleRate',
      'stateAfterClose',
      'sweepFrames',
    ]);
  });

  it('plays nothing once the run was stopped, and still stops the microphone', async () => {
    const log = fresh();
    const stop = new AbortController();
    stop.abort();
    await expect(
      acousticResponseCollector.collect(fakeContext(fakeBrowser(log), { signal: stop.signal })),
    ).rejects.toThrow();
    expect(log.events).not.toContain('start');
    expect(log.events).toContain('track stop');
  });

  it('fails without a value, and plays nothing, when the context does not start', async () => {
    const log = fresh();
    await expect(
      acousticResponseCollector.collect(fakeContext(fakeBrowser(log, { stuck: true }))),
    ).rejects.toMatchObject({ name: 'InvalidStateError' });
    expect(log.events).not.toContain('start');
    expect(log.events).toContain('track stop');
    expect(log.events).toContain('close');
  });

  it('stops the sweep and keeps no value when the page is hidden while it plays', async () => {
    const log = fresh();
    await expect(
      acousticResponseCollector.collect(
        fakeContext(fakeBrowser(log, { hideOnSweep: true }), { tickMs: 50 }),
      ),
    ).rejects.toMatchObject({ name: 'InvalidStateError' });
    expect(log.events.filter((e) => e === 'stop').length).toBeGreaterThan(0);
    expect(log.events).toContain('track stop');
    expect(log.events).toContain('close');
  });

  it('does not open the microphone or play in a hidden page', async () => {
    const log = fresh();
    await expect(
      acousticResponseCollector.collect(fakeContext(fakeBrowser(log, { hidden: true }))),
    ).rejects.toMatchObject({ name: 'InvalidStateError' });
    expect(log.constraints).toBeNull();
    expect(log.events).toEqual([]);
  });

  it('builds a faded sweep and third-octave bands', () => {
    const samples = sweepSamples(48_000);
    expect(samples).toHaveLength(48_000);
    expect(samples[0]).toBe(0);
    expect(Math.abs(samples[samples.length - 1] ?? 1)).toBeLessThan(1e-6);
    expect(Math.max(...samples.map(Math.abs))).toBeLessThanOrEqual(1);
    const ranges = bandBins(48_000, 2048);
    expect(ranges).toHaveLength(ACOUSTIC_RESPONSE_PARAMS.bandsHz.length);
    // 1 kHz covers 891–1122 Hz: bins of 11.72 Hz from 77 to 95.
    expect(ranges[6]).toEqual([77, 95]);
    const bins = new Float32Array(2048).fill(Number.NEGATIVE_INFINITY);
    bins.fill(-20, 77, 96);
    expect(toDb(bandPowers(bins, ranges)[6] ?? 0)).toBeCloseTo(-20);
    expect(toDb(bandPowers(bins, ranges)[0] ?? 0)).toBeNull();
  });
});
