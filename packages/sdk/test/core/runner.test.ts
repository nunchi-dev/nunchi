import { describe, expect, it } from 'vitest';
import { runCollector, runCollectors, skipReason } from '../../src/core/runner.js';
import type { CollectContext, Collector } from '../../src/core/types.js';
import { fakeEnvironment } from '../fake-env.js';

function collector(overrides: Partial<Collector> & Pick<Collector, 'collect'>): Collector {
  return {
    id: 'render.canvas2d',
    version: 1,
    tier: 'T1',
    stability: 'S',
    cost: 'cheap',
    contexts: ['window'],
    timeoutMs: 200,
    ...overrides,
  };
}

const options = (overrides: Partial<Parameters<typeof runCollectors>[1]> = {}) => ({
  env: fakeEnvironment({}),
  context: 'window' as const,
  consentTier: 'T1' as const,
  ...overrides,
});

describe('runCollector', () => {
  it('records the raw value, the version and the elapsed time', async () => {
    const result = await runCollector(collector({ collect: async () => ({ a: 1 }) }), options());
    expect(result).toEqual({
      id: 'render.canvas2d',
      v: 1,
      ctx: 'window',
      ok: true,
      err: null,
      ms: 5,
      raw: { a: 1 },
      runs: 1,
    });
  });

  it('tells the collector what the visitor granted through the consent UI', async () => {
    const seen = collector({ collect: async (ctx: CollectContext) => ctx.grantedPermissions });
    expect((await runCollector(seen, options())).raw).toEqual([]);
    const granted = options({ grantedPermissions: ['research-contribution'] });
    expect((await runCollector(seen, granted)).raw).toEqual(['research-contribution']);
  });

  it('tells the collector when its time limit ends, on the clock of env.now()', async () => {
    // A collector that waits for something open-ended can return shortly before it instead of
    // being cut off.
    let seen = Number.NaN;
    const env = { ...fakeEnvironment({}), now: () => 2000 };
    const result = await runCollector(
      collector({
        timeoutMs: 750,
        collect: async ({ deadline }) => {
          seen = deadline;
          return {};
        },
      }),
      { env, context: 'window', consentTier: 'T1' },
    );
    expect(result.ok).toBe(true);
    expect(seen).toBe(2750);
  });

  it('captures the error name and message exactly as thrown', async () => {
    const result = await runCollector(
      collector({
        collect: async () => {
          throw new TypeError('boom');
        },
      }),
      options(),
    );
    expect(result.ok).toBe(false);
    expect(result.err).toEqual({ name: 'TypeError', message: 'boom' });
    expect(result.timedOut).toBeUndefined();
  });

  // CI's slow WebKit runs: engine.timers timed out, because its second ran while the rendering
  // collectors started together with it did their synchronous work.
  it('does not count the synchronous work of other collectors toward a time limit', async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const busy = collector({
      id: 'env.screen',
      collect: async () => {
        const end = performance.now() + 120;
        while (performance.now() < end);
        return 'busy';
      },
    });
    const quick = collector({
      id: 'env.navigator',
      timeoutMs: 60,
      collect: async () => {
        await wait(5);
        return 'quick';
      },
    });
    const report = await runCollectors([busy, quick, busy], options());
    expect(report.results.map((result) => result.err)).toEqual([null, null, null]);
  });

  // nunchi-dev/nunchi#59: the overdue timer of the limit ran before the event that the collector
  // was waiting for, and the result was lost.
  describe('when the thread was blocked past a time limit', () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const blocks = collector({
      id: 'env.screen',
      timeoutMs: 5000,
      collect: async () => {
        await wait(1);
        const end = performance.now() + 200;
        while (performance.now() < end);
        return 'blocked';
      },
    });

    it('keeps a result that needs the event loop once more', async () => {
      const waits = collector({
        id: 'env.navigator',
        timeoutMs: 80,
        collect: async () => {
          await wait(30);
          await wait(5);
          return 'waited';
        },
      });
      const report = await runCollectors([waits, blocks], options());
      expect(report.results).toMatchObject([
        { id: 'env.navigator', ok: true, raw: 'waited' },
        { id: 'env.screen', ok: true },
      ]);
    });

    it('still times out, one short turn later', async () => {
      const never = collector({ timeoutMs: 80, collect: () => new Promise(() => {}) });
      const started = performance.now();
      const report = await runCollectors([never, blocks], options());
      expect(report.results[0]).toMatchObject({
        ok: false,
        timedOut: true,
        err: { name: 'TimeoutError', message: 'render.canvas2d exceeded 80 ms' },
      });
      expect(performance.now() - started).toBeLessThan(500);
    });
  });

  it('turns synchronous throws and non-Error values into failures', async () => {
    const result = await runCollector(
      collector({
        collect: () => {
          throw 'plain string';
        },
      }),
      options(),
    );
    expect(result.err).toEqual({ name: 'NonError', message: 'plain string' });
  });

  it('times out, aborts the collector signal and reports timedOut', async () => {
    let seen: CollectContext | undefined;
    const result = await runCollector(
      collector({
        timeoutMs: 20,
        collect: (ctx) => {
          seen = ctx;
          return new Promise(() => {});
        },
      }),
      options(),
    );
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.err?.name).toBe('TimeoutError');
    expect(seen?.signal.aborted).toBe(true);
  });

  it('marks repeated runs as stable when every run serialises identically', async () => {
    const result = await runCollector(
      collector({ repeat: 2, collect: async () => ({ b: 2, a: [1, 2] }) }),
      options(),
    );
    expect(result.runs).toBe(2);
    expect(result.stableAcrossRuns).toBe(true);
    expect(result.rawRuns).toBeUndefined();
  });

  it('keeps every run when repeated runs disagree (noise evidence)', async () => {
    let call = 0;
    const result = await runCollector(
      collector({
        repeat: 2,
        collect: async () => {
          call += 1;
          return { value: call };
        },
      }),
      options(),
    );
    expect(result.stableAcrossRuns).toBe(false);
    expect(result.rawRuns).toEqual([{ value: 1 }, { value: 2 }]);
    expect(result.raw).toEqual({ value: 1 });
  });

  it('always runs cleanup, also after a failure', async () => {
    let cleaned = 0;
    await runCollector(
      collector({
        collect: async () => {
          throw new Error('fail');
        },
        cleanup: async () => {
          cleaned += 1;
        },
      }),
      options(),
    );
    expect(cleaned).toBe(1);
  });
});

describe('skipReason', () => {
  it('skips collectors above the consented tier', () => {
    const c = collector({ id: 'hw.geolocation', tier: 'T3', collect: async () => null });
    expect(skipReason(c, options())).toBe('consent');
  });

  it('skips collectors that do not run in the current context', () => {
    const c = collector({ contexts: ['worker'], collect: async () => null });
    expect(skipReason(c, options())).toBe('context');
  });

  it('enforces secure context, isolation, activation and permission requirements', () => {
    const env = fakeEnvironment({}, { isSecureContext: false });
    expect(
      skipReason(
        collector({ requires: { secureContext: true }, collect: async () => null }),
        options({ env }),
      ),
    ).toBe('secure-context');
    expect(
      skipReason(
        collector({ requires: { crossOriginIsolated: true }, collect: async () => null }),
        options(),
      ),
    ).toBe('cross-origin-isolation');
    expect(
      skipReason(
        collector({ requires: { userActivation: true }, collect: async () => null }),
        options(),
      ),
    ).toBe('user-activation');
    const gated = collector({
      tier: 'T3',
      requires: { permission: ['geolocation'] },
      collect: async () => null,
    });
    expect(skipReason(gated, options({ consentTier: 'T3' }))).toBe('permission');
    expect(
      skipReason(gated, options({ consentTier: 'T3', grantedPermissions: ['geolocation'] })),
    ).toBeNull();
  });

  it('skips collectors the collection plan left out', () => {
    const c = collector({ collect: async () => null });
    expect(skipReason(c, options({ only: ['env.navigator'] }))).toBe('plan');
    expect(skipReason(c, options({ only: ['render.canvas2d'] }))).toBeNull();
    expect(skipReason(c, options())).toBeNull();
  });

  it('reports a missing consent before a plan omission', () => {
    const c = collector({ id: 'hw.geolocation', tier: 'T3', collect: async () => null });
    expect(skipReason(c, options({ only: [] }))).toBe('consent');
  });

  it('skips collectors whose feature test fails or throws', () => {
    const missing = collector({ supports: () => false, collect: async () => null });
    expect(skipReason(missing, options())).toBe('unsupported');
    const throwing = collector({
      supports: () => {
        throw new Error('probe failed');
      },
      collect: async () => null,
    });
    expect(skipReason(throwing, options())).toBe('unsupported');
    const present = collector({ supports: () => true, collect: async () => null });
    expect(skipReason(present, options())).toBeNull();
  });
});

describe('runCollectors', () => {
  it('runs eligible collectors and reports skipped ones with a reason', async () => {
    const report = await runCollectors(
      [
        collector({ collect: async () => 'ok' }),
        collector({ id: 'hw.geolocation', tier: 'T3', collect: async () => 'never' }),
      ],
      options(),
    );
    expect(report.results.map((r) => [r.id, r.ok])).toEqual([['render.canvas2d', true]]);
    expect(report.skipped).toEqual([{ id: 'hw.geolocation', reason: 'consent' }]);
  });
});
