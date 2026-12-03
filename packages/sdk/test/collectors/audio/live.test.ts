import { describe, expect, it, vi } from 'vitest';
import { audioCollectors } from '../../../src/collectors/audio/index.js';
import { liveFftCollector } from '../../../src/collectors/audio/liveFftReplica.js';
import { livePropsCollector } from '../../../src/collectors/audio/liveProps.js';
import { runCollectors } from '../../../src/core/runner.js';
import { fakeEnvironment } from '../../fake-env.js';
import { testContext } from '../_shared/context.js';
import {
  type FakeAnalyser,
  type FakeGain,
  FakeOfflineAudioContext,
  type FakeOscillator,
  fakeAudioContextClass,
} from './fake-audio.js';

describe('audio.live.props (A4)', () => {
  it('is T2 and needs user activation (plan §1.3, §7.3)', () => {
    expect(livePropsCollector.tier).toBe('T2');
    expect(livePropsCollector.requires).toEqual({ userActivation: true });
  });

  it('never creates a live context before a user gesture or below T2 consent', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass();
    const global = { AudioContext: FakeAudioContext };
    const noGesture = await runCollectors([livePropsCollector], {
      env: fakeEnvironment(global),
      context: 'window',
      consentTier: 'T2',
    });
    expect(noGesture.skipped).toEqual([{ id: 'audio.live.props', reason: 'user-activation' }]);
    const belowT2 = await runCollectors([livePropsCollector], {
      env: fakeEnvironment(global, { userActivation: true }),
      context: 'window',
      consentTier: 'T1',
    });
    expect(belowT2.skipped).toEqual([{ id: 'audio.live.props', reason: 'consent' }]);
    expect(instances).toHaveLength(0);
  });

  it('reads the properties and closes the context before returning', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({ state: 'running' });
    const raw = await livePropsCollector.collect(testContext({ AudioContext: FakeAudioContext }));
    expect(raw).toEqual({
      sampleRate: 48000,
      baseLatency: 0.01,
      outputLatency: 0.032,
      maxChannelCount: 2,
      initialState: 'running',
      sinkIdSupported: true,
    });
    expect(instances.map((audio) => audio.realState)).toEqual(['closed']);
    expect(instances[0]?.log).toEqual(['close']);
  });

  it('closes the context even when a getter throws', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({ throwingBaseLatency: true });
    const raw = await livePropsCollector.collect(testContext({ AudioContext: FakeAudioContext }));
    expect(raw.baseLatency).toBeNull();
    expect(instances[0]?.realState).toBe('closed');
  });

  it('closes the context when the state getter itself throws (review sdk-audio-3)', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({
      state: 'running',
      throwingState: true,
    });
    const raw = await livePropsCollector.collect(testContext({ AudioContext: FakeAudioContext }));
    expect(raw.initialState).toBeNull();
    expect(raw.sampleRate).toBe(48000);
    expect(instances[0]?.closeCalls).toBe(1);
    expect(instances[0]?.realState).toBe('closed');
  });

  it('gives up waiting for a close() that never settles, after calling it', async () => {
    vi.useFakeTimers();
    try {
      const { FakeAudioContext, instances } = fakeAudioContextClass({
        state: 'running',
        hangingClose: true,
      });
      let settled = false;
      const pending = livePropsCollector
        .collect(testContext({ AudioContext: FakeAudioContext }))
        .then((raw) => {
          settled = true;
          return raw;
        });
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).initialState).toBe('running');
      expect(instances[0]?.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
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
    expect(instances.map((audio) => audio.realState)).toEqual(['closed']);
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
    expect(instances.every((audio) => audio.realState === 'closed')).toBe(true);
  });

  it('tears down and closes when the state getter throws, and cleanup has nothing left', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({
      state: 'running',
      throwingState: true,
    });
    const ctx = testContext({ AudioContext: FakeAudioContext }, { userActivation: true });
    const raw = await liveFftCollector.collect(ctx);
    expect(raw).toMatchObject({ timedOut: false, stateAtCreate: null, stateAfterClose: null });
    const audio = instances[0];
    expect(audio?.log.slice(-6)).toEqual([
      'stop',
      'disconnect:oscillator',
      'disconnect:analyser',
      'disconnect:processor',
      'disconnect:gain',
      'close',
    ]);
    expect(audio?.realState).toBe('closed');
    // The context was forgotten: the runner's cleanup neither throws nor closes it again.
    await expect(liveFftCollector.cleanup?.()).resolves.toBeUndefined();
    expect(audio?.closeCalls).toBe(1);
  });

  it('reaches close() when the callback setter throws on every assignment', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({
      state: 'running',
      throwingProcessorSetter: 'always',
    });
    const ctx = testContext({ AudioContext: FakeAudioContext }, { userActivation: true });
    await expect(liveFftCollector.collect(ctx)).rejects.toThrow('tampered setter');
    const audio = instances[0];
    // The oscillator never started, so stop() has nothing to do; every node is still disconnected.
    expect(audio?.log.filter((entry) => entry.startsWith('disconnect:'))).toHaveLength(4);
    expect(audio?.log.at(-1)).toBe('close');
    expect(audio?.realState).toBe('closed');
    await expect(liveFftCollector.cleanup?.()).resolves.toBeUndefined();
    expect(audio?.closeCalls).toBe(1);
  });

  it('reads the bins once even when the callback cannot be detached', async () => {
    const { FakeAudioContext, instances } = fakeAudioContextClass({
      state: 'running',
      throwingProcessorSetter: 'null',
      callbackRepeats: 3,
    });
    const ctx = testContext({ AudioContext: FakeAudioContext }, { userActivation: true });
    const raw = await liveFftCollector.collect(ctx);
    expect(raw.timedOut).toBe(false);
    const audio = instances[0];
    // Let the remaining callbacks of the still-attached handler fire.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((audio?.nodes[1] as FakeAnalyser | undefined)?.reads).toBe(1);
    expect(ctx.sunk).toHaveLength(1);
    expect(audio?.log.at(-1)).toBe('close');
    expect(audio?.realState).toBe('closed');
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
  const run = (options: Parameters<typeof fakeAudioContextClass>[0], userActivation = true) => {
    const { FakeAudioContext, instances } = fakeAudioContextClass(options);
    const report = runCollectors(audioCollectors, {
      env: fakeEnvironment(
        { AudioContext: FakeAudioContext, OfflineAudioContext: FakeOfflineAudioContext },
        { userActivation },
      ),
      context: 'window',
      consentTier: 'T4',
    });
    return { report, instances };
  };

  it('leaves every live AudioContext closed after a full research-mode run', async () => {
    const { report, instances } = run({ state: 'running' });
    const fft = (await report).results.find((result) => result.id === 'audio.live.fft');
    expect(fft?.runs).toBe(3);
    // One context for audio.live.props and one per audio.live.fft run.
    expect(instances).toHaveLength(4);
    expect(instances.map((audio) => audio.realState)).toEqual([
      'closed',
      'closed',
      'closed',
      'closed',
    ]);
  });

  it('closes every context on a page that tampers with AudioContext.state', async () => {
    const { report, instances } = run({ state: 'running', throwingState: true });
    const results = (await report).results;
    expect(results.find((result) => result.id === 'audio.live.props')?.ok).toBe(true);
    expect(results.find((result) => result.id === 'audio.live.fft')?.ok).toBe(true);
    expect(instances).toHaveLength(4);
    expect(instances.map((audio) => [audio.closeCalls, audio.realState])).toEqual([
      [1, 'closed'],
      [1, 'closed'],
      [1, 'closed'],
      [1, 'closed'],
    ]);
  });

  it('creates no live AudioContext at all before a user gesture, at any consent tier', async () => {
    const { report, instances } = run({ state: 'suspended' }, false);
    expect((await report).skipped).toEqual(
      expect.arrayContaining([
        { id: 'audio.live.props', reason: 'user-activation' },
        { id: 'audio.live.fft', reason: 'user-activation' },
      ]),
    );
    expect(instances).toHaveLength(0);
  });
});
