import { describe, expect, it, vi } from 'vitest';
import { micTrackCollector } from '../../../src/collectors/audio/mic-track.js';
import { runCollector, skipReason } from '../../../src/core/runner.js';
import { fakeContext, fakeEnvironment } from '../../fake-env.js';

function microphone(stopped: string[], settings: Record<string, unknown> = {}) {
  const track = {
    kind: 'audio',
    label: 'MacBook Pro Microphone',
    getSettings: () => ({
      sampleRate: 48_000,
      channelCount: 1,
      echoCancellation: true,
      deviceId: 'default',
      groupId: 'g1',
      ...settings,
    }),
    getCapabilities: () => ({
      sampleRate: { min: 44_100, max: 96_000 },
      echoCancellation: [true, false],
    }),
    stop: () => stopped.push('audio'),
  };
  return {
    mediaDevices: {
      getSupportedConstraints: () => ({ sampleRate: true, latency: true, zoom: false }),
      getUserMedia: async (constraints: unknown) => {
        expect(constraints).toEqual({ audio: true, video: false });
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  };
}

describe('audio.mic-track', () => {
  it('never runs without the microphone consent', () => {
    const base = (grantedPermissions: string[]) => ({
      env: fakeEnvironment({ navigator: microphone([]) }),
      context: 'window' as const,
      consentTier: 'T3' as const,
      grantedPermissions,
    });
    expect(skipReason(micTrackCollector, { ...base(['microphone']), consentTier: 'T1' })).toBe(
      'consent',
    );
    expect(skipReason(micTrackCollector, base(['camera']))).toBe('permission');
    expect(skipReason(micTrackCollector, base(['microphone']))).toBeNull();
  });

  it('reads the track and stops it straight away', async () => {
    const stopped: string[] = [];
    const raw = await micTrackCollector.collect(fakeContext({ navigator: microphone(stopped) }));
    expect(raw.label).toBe('MacBook Pro Microphone');
    // deviceId and groupId are per-origin random identifiers, read by hw.device-list.
    expect(Object.keys(raw.settings ?? {})).toEqual([
      'channelCount',
      'echoCancellation',
      'sampleRate',
    ]);
    expect(raw.settings).toMatchObject({ sampleRate: 48_000, echoCancellation: true });
    expect(raw.capabilities).toEqual({
      echoCancellation: [true, false],
      sampleRate: { max: 96_000, min: 44_100 },
    });
    expect(raw.supportedConstraints).toEqual(['latency', 'sampleRate']);
    expect(stopped).toEqual(['audio']);
  });

  it('stops the track when the visitor allows only after the run timed out', async () => {
    vi.useFakeTimers();
    try {
      const stopped: string[] = [];
      const navigator = microphone(stopped);
      const open = navigator.mediaDevices.getUserMedia;
      // The prompt is answered long after the collector's timeout.
      const late = 3 * micTrackCollector.timeoutMs;
      navigator.mediaDevices.getUserMedia = (constraints: unknown) =>
        new Promise((resolve) => setTimeout(() => resolve(open(constraints)), late));
      const pending = runCollector(micTrackCollector, {
        env: fakeEnvironment({ navigator, isSecureContext: true }, { isSecureContext: true }),
        context: 'window',
        consentTier: 'T3',
        grantedPermissions: ['microphone'],
      });
      await vi.advanceTimersByTimeAsync(micTrackCollector.timeoutMs + 1);
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.err?.name).toBe('TimeoutError');
      expect(stopped).toEqual([]);
      await vi.advanceTimersByTimeAsync(late);
      expect(stopped).toEqual(['audio']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops the track even when reading it throws', async () => {
    const stopped: string[] = [];
    const navigator = microphone(stopped, {
      get latency(): number {
        throw new Error('broken getter');
      },
    });
    await expect(micTrackCollector.collect(fakeContext({ navigator }))).rejects.toThrow(
      'broken getter',
    );
    expect(stopped).toEqual(['audio']);
  });

  it('keeps settings in the jsvalue form and capabilities null where the method is missing', async () => {
    const track = {
      label: '',
      getSettings: () => ({ latency: Number.NaN }),
      stop() {},
    };
    const raw = await micTrackCollector.collect(
      fakeContext({
        navigator: {
          mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) },
        },
      }),
    );
    expect(raw).toEqual({
      label: '',
      settings: { latency: { $js: 'number', v: 'NaN' } },
      capabilities: null,
      supportedConstraints: null,
    });
  });

  it('passes on a denied prompt as the browser named it', async () => {
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    const run = micTrackCollector.collect(
      fakeContext({
        navigator: { mediaDevices: { getUserMedia: async () => Promise.reject(denied) } },
      }),
    );
    await expect(run).rejects.toMatchObject({ name: 'NotAllowedError' });
  });
});
