import { describe, expect, it } from 'vitest';
import { registryIndex } from '../../src/core/registry.js';
import { runCollector } from '../../src/core/runner.js';
import {
  type IdleScheduler,
  phaseOf,
  runSchedule,
  START_SLICE_MS,
} from '../../src/core/scheduler.js';
import type { Collector, RunReport } from '../../src/core/types.js';
import { fakeEnvironment } from '../fake-env.js';

function collector(overrides: Partial<Collector> & Pick<Collector, 'id'>): Collector {
  return {
    version: 1,
    tier: 'T1',
    stability: 'S',
    cost: 'cheap',
    contexts: ['window'],
    timeoutMs: 200,
    collect: async () => overrides.id,
    ...overrides,
  };
}

const immediateIdle: IdleScheduler = (callback) =>
  setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 0);

const options = (overrides: Record<string, unknown> = {}) => ({
  env: fakeEnvironment({}, { tickMs: 1 }),
  context: 'window' as const,
  consentTier: 'T2' as const,
  idle: immediateIdle,
  ...overrides,
});

describe('phases', () => {
  it('defaults the phase by tier and honours an explicit phase', () => {
    expect(phaseOf(collector({ id: 'env.navigator' }))).toBe('t1');
    expect(phaseOf(collector({ id: 'env.navigator', phase: 't0' }))).toBe('t0');
    expect(phaseOf(collector({ id: 'behavior.scroll', tier: 'T2' }))).toBe('t4');
    expect(phaseOf(collector({ id: 'hw.geolocation', tier: 'T3' }))).toBe('t5');
    expect(phaseOf(collector({ id: 'ext.dom-traces', tier: 'T4' }))).toBe('research');
  });

  it('runs t0 before the asynchronous phases and reports their timing', async () => {
    const order: string[] = [];
    const report = await runSchedule(
      [
        collector({
          id: 'env.intl',
          collect: async () => {
            order.push('t1');
            return 1;
          },
        }),
        collector({
          id: 'env.navigator',
          phase: 't0',
          collect: async () => {
            order.push('t0');
            return 0;
          },
        }),
      ],
      options(),
    );
    expect(order).toEqual(['t0', 't1']);
    expect(report.phases.map((p) => p.phase)).toEqual(['t0', 't1']);
    expect(report.phases[0]).toMatchObject({ budgetMs: 30, collectors: 1, overBudget: false });
    expect(report.phases[1]?.budgetMs).toBe(400);
  });

  it('defers interaction-phase collectors and returns results in registry order', async () => {
    const report = await runSchedule(
      [
        collector({ id: 'engine.math' }),
        collector({ id: 'behavior.scroll', tier: 'T2' }),
        collector({ id: 'env.navigator', phase: 't0' }),
      ],
      options(),
    );
    expect(report.results.map((r) => r.id)).toEqual(['env.navigator', 'engine.math']);
    expect(report.deferred.map((c) => c.id)).toEqual(['behavior.scroll']);
    const interaction = await runSchedule(report.deferred, options({ phases: ['t4'] }));
    expect(interaction.results.map((r) => r.id)).toEqual(['behavior.scroll']);
  });

  it('defers a collector that needs user activation instead of skipping it', async () => {
    // Review finding sdk-core-2: collect() runs on load, before any interaction.
    const motion = collector({
      id: 'hw.motion-sensors',
      tier: 'T2',
      requires: { secureContext: true, userActivation: true },
    });
    const research = collector({
      id: 'audio.live.fft',
      tier: 'T4',
      requires: { userActivation: true },
    });
    const main = await runSchedule([motion, research], options({ consentTier: 'T4' }));
    // Review round 2: a research-phase collector that needs activation waits as well.
    expect(main.deferred.map((c) => c.id)).toEqual(['hw.motion-sensors', 'audio.live.fft']);
    expect(main.skipped).toEqual([]);
    // The interaction phase checks the requirement with a fresh environment.
    const active = fakeEnvironment({}, { tickMs: 1, userActivation: true });
    const phases = ['t4', 'research'] as const;
    const later = await runSchedule(
      main.deferred,
      options({ env: active, consentTier: 'T4', phases: [...phases] }),
    );
    expect(later.results.map((r) => [r.id, r.ok]).sort()).toEqual([
      ['audio.live.fft', true],
      ['hw.motion-sensors', true],
    ]);
    const inactive = await runSchedule(
      main.deferred,
      options({ consentTier: 'T4', phases: [...phases] }),
    );
    expect(inactive.skipped.map((s) => [s.id, s.reason]).sort()).toEqual([
      ['audio.live.fft', 'user-activation'],
      ['hw.motion-sensors', 'user-activation'],
    ]);
    // Other requirements still skip at once.
    const insecure = fakeEnvironment({}, { tickMs: 1, isSecureContext: false });
    const blocked = await runSchedule([motion], options({ env: insecure }));
    expect(blocked.deferred).toEqual([]);
    expect(blocked.skipped).toEqual([{ id: 'hw.motion-sensors', reason: 'secure-context' }]);
  });

  it('runs research collectors one at a time', async () => {
    let running = 0;
    let most = 0;
    const timed = (id: Collector['id']) =>
      collector({
        id,
        tier: 'T4',
        collect: async () => {
          running++;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 5));
          running--;
          return id;
        },
      });
    const report = await runSchedule(
      [timed('render.gpu-timing'), timed('audio.decode'), timed('ext.dom-traces')],
      options({ consentTier: 'T4' }),
    );
    expect(report.results.map((r) => r.ok)).toEqual([true, true, true]);
    expect(most).toBe(1);
  });

  it('keeps a consent-click collector out of every run but collectAfterConsent', async () => {
    const acoustic = collector({
      id: 'audio.acoustic-response',
      tier: 'T4',
      requires: { userActivation: true, permission: ['microphone'], consentCall: true },
    });
    const grants = { consentTier: 'T4', grantedPermissions: ['microphone'] };
    const main = await runSchedule([acoustic], options(grants));
    // Not waiting for the first interaction: any key or pointer input would start it. The payload
    // lists it as waiting on user activation, which only the consent click gives it.
    expect(main.deferred).toEqual([]);
    expect(main.skipped).toEqual([{ id: 'audio.acoustic-response', reason: 'user-activation' }]);
    const active = fakeEnvironment({}, { tickMs: 1, userActivation: true });
    const click = await runSchedule(
      [acoustic],
      options({ ...grants, env: active, phases: ['research'], consentCall: true }),
    );
    expect(click.results.map((r) => [r.id, r.ok])).toEqual([['audio.acoustic-response', true]]);
  });

  it('starts consent-click collectors first, without idle waits, while the click counts', async () => {
    const order: string[] = [];
    const track = (c: Collector): Collector => ({
      ...c,
      collect: async () => {
        order.push(c.id);
        return c.id;
      },
    });
    const acoustic = track(
      collector({
        id: 'audio.acoustic-response',
        tier: 'T4',
        requires: { permission: ['microphone'], consentCall: true },
      }),
    );
    const mic = track(
      collector({ id: 'audio.mic-track', tier: 'T3', requires: { permission: ['microphone'] } }),
    );
    // An idle period comes only after 300 ms: a collector that waited for it starts that late.
    const slowIdle: IdleScheduler = (callback) =>
      setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 300);
    const grants = {
      consentTier: 'T4',
      grantedPermissions: ['microphone'],
      phases: ['t5', 'research'],
      consentCall: true,
      idle: slowIdle,
    };
    const active = { navigator: { userActivation: { isActive: true } } };
    const started = Date.now();
    let acousticAt = Number.NaN;
    let micAt = Number.NaN;
    const timed = {
      ...acoustic,
      collect: async () => {
        acousticAt = Date.now() - started;
        return acoustic.collect({} as never);
      },
    };
    const timedMic = {
      ...mic,
      collect: async () => {
        micAt = Date.now() - started;
        return mic.collect({} as never);
      },
    };
    const report = await runSchedule(
      [timedMic, timed],
      options({ ...grants, env: fakeEnvironment(active, { userActivation: true }) }),
    );
    expect(order).toEqual(['audio.acoustic-response', 'audio.mic-track']);
    expect(acousticAt).toBeLessThan(300);
    // The T3 read after it does not wait for an idle period either (review 4 of #118).
    expect(micAt).toBeLessThan(300);
    // The click's collectors are timed first, as `consent-click`.
    expect(report.phases.map((p) => [p.phase, p.collectors])).toEqual([
      ['consent-click', 1],
      ['t5', 1],
    ]);
    // The click stopped counting before the run reached it: skipped, nothing played.
    order.length = 0;
    const expired = { navigator: { userActivation: { isActive: false } } };
    const late = await runSchedule(
      [mic, acoustic],
      options({ ...grants, env: fakeEnvironment(expired, { userActivation: true }) }),
    );
    expect(order).not.toContain('audio.acoustic-response');
    expect(late.skipped).toContainEqual({
      id: 'audio.acoustic-response',
      reason: 'user-activation',
    });
  });

  it('starts idle-phase collectors once the scheduler calls back', async () => {
    const pending: Array<() => void> = [];
    const manualIdle: IdleScheduler = (callback) => {
      pending.push(() => callback({ didTimeout: true, timeRemaining: () => 0 }));
    };
    let started = false;
    const run = runSchedule(
      [
        collector({
          id: 'engine.context-consistency',
          phase: 't2',
          collect: async () => {
            started = true;
            return 1;
          },
        }),
      ],
      options({ idle: manualIdle }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(false);
    for (const fire of pending) fire();
    await run;
    expect(started).toBe(true);
  });

  it('lets the page run once the t1 starts add up to START_SLICE_MS (review of #106)', async () => {
    // Each collector's synchronous part takes 20 ms of the page's main thread.
    let clock = 0;
    const events: string[] = [];
    const busy = (id: Collector['id']) =>
      collector({
        id,
        collect: async () => {
          events.push(id);
          clock += 20;
          return id;
        },
      });
    const report = await runSchedule(
      ['env.intl', 'env.screen', 'env.hardware', 'env.storage', 'env.uach'].map((id) =>
        busy(id as Collector['id']),
      ),
      options({
        env: { ...fakeEnvironment({}), now: () => clock },
        yieldToPage: async () => {
          events.push('page');
        },
      }),
    );
    expect(START_SLICE_MS).toBe(32);
    expect(events).toEqual([
      'env.intl',
      'env.screen',
      'page',
      'env.hardware',
      'env.storage',
      'page',
      'env.uach',
    ]);
    expect(report.results).toHaveLength(5);
  });

  it('gives the page a message task by default, not a background-priority one', async () => {
    let clock = 0;
    const events: string[] = [];
    // The page's MessageChannel: a message posted to port2 reaches port1 in a task of its own.
    class PageChannel {
      readonly port1: { onmessage: (() => void) | null; close: () => void } = {
        onmessage: null,
        close: () => undefined,
      };
      readonly port2 = {
        postMessage: () => {
          events.push('page');
          setTimeout(() => this.port1.onmessage?.(), 0);
        },
      };
    }
    await runSchedule(
      (['env.intl', 'env.screen'] as const).map((id) =>
        collector({
          id,
          collect: async () => {
            events.push(id);
            clock += 40;
            return id;
          },
        }),
      ),
      options({
        env: {
          ...fakeEnvironment({ MessageChannel: PageChannel, scheduler: { postTask: () => {} } }),
          now: () => clock,
        },
      }),
    );
    expect(events).toEqual(['env.intl', 'page', 'env.screen']);
  });

  it('starts t1 collectors right after t0, without waiting for an idle period (#63)', async () => {
    const pending: Array<() => void> = [];
    const manualIdle: IdleScheduler = (callback) => {
      pending.push(() => callback({ didTimeout: true, timeRemaining: () => 0 }));
    };
    const started: string[] = [];
    const run = runSchedule(
      [
        collector({
          id: 'env.navigator',
          phase: 't0',
          collect: async () => {
            started.push('t0');
            return 0;
          },
        }),
        collector({
          id: 'env.intl',
          collect: async () => {
            started.push('t1');
            return 1;
          },
        }),
        collector({
          id: 'engine.context-consistency',
          phase: 't2',
          collect: async () => {
            started.push('t2');
            return 2;
          },
        }),
      ],
      options({ idle: manualIdle }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(['t0', 't1']);
    for (const fire of pending) fire();
    await run;
    expect(started).toEqual(['t0', 't1', 't2']);
  });

  it('starts t1 collectors costliest first and still reports them in registry order', async () => {
    const started: string[] = [];
    const make = (id: Collector['id'], cost: Collector['cost']) =>
      collector({
        id,
        cost,
        collect: async () => {
          started.push(id);
          return id;
        },
      });
    const report = await runSchedule(
      [make('env.intl', 'cheap'), make('render.fonts', 'medium'), make('render.canvas2d', 'heavy')],
      options(),
    );
    expect(started).toEqual(['render.canvas2d', 'render.fonts', 'env.intl']);
    const order = report.results.map((r) => r.id);
    expect(order).toEqual([...order].sort((a, b) => registryIndex(a) - registryIndex(b)));
  });

  it('merges reports from other contexts as phase t2 and keeps their blobs', async () => {
    const blob = { sha256: 'b'.repeat(64), mediaType: 'x/y', data: new Uint8Array([1]) };
    const workerReport: RunReport = {
      results: [
        {
          id: 'env.navigator',
          v: 1,
          ctx: 'worker',
          ok: true,
          err: null,
          ms: 1,
          raw: { a: 1 },
          runs: 1,
          blobRefs: [blob.sha256],
        },
      ],
      skipped: [{ id: 'env.screen', reason: 'context' }],
      blobs: [blob],
    };
    const report = await runSchedule([collector({ id: 'env.navigator' })], {
      ...options(),
      contextRunners: [async () => workerReport, async () => Promise.reject(new Error('x'))],
    });
    expect(report.results.map((r) => [r.id, r.ctx])).toEqual([
      ['env.navigator', 'window'],
      ['env.navigator', 'worker'],
    ]);
    expect(report.skipped).toEqual([]);
    expect(report.blobs).toEqual([blob]);
    expect(report.phases.find((p) => p.phase === 't2')?.collectors).toBe(2);
  });

  it('skips collectors outside the plan or the consent', async () => {
    const report = await runSchedule(
      [collector({ id: 'env.intl' }), collector({ id: 'hw.geolocation', tier: 'T3' })],
      options({ only: ['hw.geolocation'] }),
    );
    expect(report.results).toEqual([]);
    expect(report.skipped).toEqual([
      { id: 'env.intl', reason: 'plan' },
      { id: 'hw.geolocation', reason: 'consent' },
    ]);
  });
});

describe('blobs in results', () => {
  it('records content refs and keeps repeated identical blobs stable', async () => {
    const result = await runCollector(
      collector({
        id: 'render.canvas2d',
        repeat: 2,
        collect: async (ctx) => ({
          png: await ctx.attachBlob({ mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) }),
        }),
      }),
      options(),
    );
    expect(result.stableAcrossRuns).toBe(true);
    expect(result.blobRefs).toHaveLength(1);
    expect((result.raw as { png: string }).png).toBe(result.blobRefs?.[0]);
  });

  it('flags runs whose blob bytes differ, keeping both refs', async () => {
    let call = 0;
    const result = await runCollector(
      collector({
        id: 'render.canvas2d',
        repeat: 2,
        collect: async (ctx) => {
          call += 1;
          return {
            png: await ctx.attachBlob({ mediaType: 'image/png', data: new Uint8Array([call]) }),
          };
        },
      }),
      options(),
    );
    expect(result.stableAcrossRuns).toBe(false);
    expect(result.blobRefs).toHaveLength(2);
    expect(result.rawRuns).toHaveLength(2);
  });

  it('refuses blobs after the collector timed out', async () => {
    let late: Promise<unknown> | undefined;
    const result = await runCollector(
      collector({
        id: 'render.canvas2d',
        timeoutMs: 10,
        collect: (ctx) =>
          new Promise(() => {
            setTimeout(() => {
              late = ctx
                .attachBlob({ mediaType: 'x/y', data: new Uint8Array(1) })
                .catch((error: unknown) => error);
            }, 200);
          }),
      }),
      options(),
    );
    expect(result.timedOut).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(String(await late)).toMatch(/exceeded/);
  });
});
