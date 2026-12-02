import { describe, expect, it } from 'vitest';
import { audioCollectors } from '../../../src/collectors/audio/index.js';
import { liveFftCollector } from '../../../src/collectors/audio/liveFftReplica.js';
import { livePropsCollector } from '../../../src/collectors/audio/liveProps.js';
import { runCollectors } from '../../../src/core/runner.js';
import { fakeEnvironment } from '../../fake-env.js';
import { testContext } from '../_shared/context.js';
import {
  type FakeGain,
  FakeOfflineAudioContext,
  type FakeOscillator,
  fakeAudioContextClass,
} from './fake-audio.js';

describe('audio.live.props (A4)', () => {
  it('reads the properties and closes the context before returning', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({ state: 'suspended' });
    const raw = await livePropsCollector.collect(testContext({ AudioContext: FakeAudioContext }));
    expect(raw).toEqual({
      sampleRate: 48000,
      baseLatency: 0.01,
      outputLatency: 0.032,
      maxChannelCount: 2,
      initialState: 'suspended',
      sinkIdSupported: true,
    });
    expect(instances.map((audio) => audio.state)).toEqual(['closed']);
    expect(instances[0]?.log).toEqual(['close']);
  });

  it('closes the context even when a getter throws', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({ throwingBaseLatency: true });
    const raw = await livePropsCollector.collect(testContext({ AudioContext: FakeAudioContext }));
    expect(raw.baseLatency).toBeNull();
    expect(instances[0]?.state).toBe('closed');
  });
});

describe('audio.live.fft (A5, AliExpress replica)', () => {
  it('is research tier only and needs user activation', () => {
    expect(liveFftCollector.tier).toBe('T4');
    expect(liveFftCollector.requires).toEqual({ userActivation: true });
    expect(liveFftCollector.repeat).toBe(3);
  });

  it('reads the bins once, then stops, disconnects and closes', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({ state: 'running' });
    const ctx = testContext({ AudioContext: FakeAudioContext }, { userActivation: true });
    const raw = await liveFftCollector.collect(ctx);
    expect(raw).toMatchObject({
      timedOut: false,
      binCount: 1024,
      nonFiniteBins: 1,
      stateAtCreate: 'running',
      stateAfterClose: 'closed',
    });
    expect(raw.binsSha256).toBe(ctx.sunk[0]?.sha256);
    expect(ctx.sunk[0]?.mediaType).toBe('application/vnd.nunchi.f32le');
    // Teardown order (as the W7 demo test requires): stop, disconnect every node, then close.
    const lifecycle = instances[0]?.log.filter(
      (entry) => !entry.startsWith('connect:') && !entry.startsWith('processor('),
    );
    expect(lifecycle).toEqual([
      'start',
      'stop',
      'disconnect:oscillator',
      'disconnect:analyser',
      'disconnect:processor',
      'disconnect:gain',
      'close',
    ]);
    expect(instances[0]?.processor?.onaudioprocess).toBeNull();
  });

  it('builds the published graph exactly (W7 demo replica test, ported)', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({ state: 'running' });
    await liveFftCollector.collect(
      testContext({ AudioContext: FakeAudioContext }, { userActivation: true }),
    );
    const audio = instances[0];
    const [oscillator, analyser, processor, gain] = audio?.nodes ?? [];
    expect((oscillator as FakeOscillator).type).toBe('sawtooth');
    expect((oscillator as FakeOscillator).frequency.value).toBe(440);
    expect((gain as FakeGain).gain.value).toBe(0);
    expect(audio?.log).toContain('processor(4096,1,1)');
    // Connections are cleared by teardown; the log order proves the chain was torn down fully.
    expect(audio?.log.filter((entry) => entry.startsWith('disconnect:'))).toEqual([
      'disconnect:oscillator',
      'disconnect:analyser',
      'disconnect:processor',
      'disconnect:gain',
    ]);
    expect(audio?.log.filter((entry) => entry.startsWith('connect:'))).toEqual([
      'connect:oscillator->analyser',
      'connect:analyser->processor',
      'connect:processor->gain',
      'connect:gain->destination',
    ]);
    expect(processor && analyser).toBeTruthy();
  });

  it('closes the context when building the graph fails', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({
      state: 'running',
      failOn: 'createScriptProcessor',
    });
    const ctx = testContext({ AudioContext: FakeAudioContext }, { userActivation: true });
    await expect(liveFftCollector.collect(ctx)).rejects.toThrow('nope');
    expect(instances.map((audio) => audio.state)).toEqual(['closed']);
  });

  it('still tears down when no audio callback arrives (aborted wait)', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({
      state: 'suspended',
      callbackAfterMs: null,
    });
    const controller = new AbortController();
    const ctx = testContext(
      { AudioContext: FakeAudioContext },
      { userActivation: true, signal: controller.signal },
    );
    const pending = liveFftCollector.collect(ctx);
    setTimeout(() => controller.abort(), 5);
    const raw = await pending;
    expect(raw.timedOut).toBe(true);
    expect(raw.binsSha256).toBeNull();
    expect(raw.stateAfterClose).toBe('closed');
    expect(instances.every((audio) => audio.state === 'closed')).toBe(true);
  });

  it('is skipped below research consent and without user activation', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass();
    const global = { AudioContext: FakeAudioContext };
    const t1 = await runCollectors([liveFftCollector], {
      env: fakeEnvironment(global, { userActivation: true }),
      context: 'window',
      consentTier: 'T1',
    });
    expect(t1.skipped).toEqual([{ id: 'audio.live.fft', reason: 'consent' }]);
    const inactive = await runCollectors([liveFftCollector], {
      env: fakeEnvironment(global),
      context: 'window',
      consentTier: 'T4',
    });
    expect(inactive.skipped).toEqual([{ id: 'audio.live.fft', reason: 'user-activation' }]);
    expect(instances).toHaveLength(0);
  });
});

describe('Bluetooth multipoint regression (unit level)', () => {
  it('leaves every live AudioContext closed after a full research-mode run', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({ state: 'running' });
    const report = await runCollectors(audioCollectors, {
      env: fakeEnvironment(
        { AudioContext: FakeAudioContext, OfflineAudioContext: FakeOfflineAudioContext },
        { userActivation: true },
      ),
      context: 'window',
      consentTier: 'T4',
    });
    const fft = report.results.find((result) => result.id === 'audio.live.fft');
    expect(fft?.runs).toBe(3);
    // One context for audio.live.props and one per audio.live.fft run.
    expect(instances).toHaveLength(4);
    expect(instances.map((audio) => audio.state)).toEqual(['closed', 'closed', 'closed', 'closed']);
  });
});
