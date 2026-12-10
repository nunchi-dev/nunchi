import type { MicrobenchRaw } from '../../../src/collectors/engine/microbench.js';
import type { TimersRaw } from '../../../src/collectors/engine/timers.js';
import type { WasmRaw } from '../../../src/collectors/engine/wasm.js';
import type { RunReport, SignalResult } from '../../../src/index.js';
import { expect, test } from '../harness.js';

interface Snapshot {
  globalScope: string;
  userAgent: string | null;
  hardwareConcurrency: number | null;
}

interface MemberCheck {
  member: string;
  present: boolean;
  native: boolean | null;
  foreignReceiver: unknown;
}

const snapshots = (results: readonly SignalResult[]) =>
  results.filter((r) => r.id === 'engine.context-consistency');

test.describe('engine collectors (J1–J8)', () => {
  // The guard's honest wrappers are non-native on purpose; J8 must see a clean page here.
  test.use({ guard: false });

  test('run in every engine without failures', async ({ harness }) => {
    await harness.open();
    const report = await harness.run({
      ids: [
        'engine.math',
        'engine.errors',
        'engine.es-features',
        'engine.wasm',
        'engine.timers',
        'engine.microbench',
        'engine.context-consistency',
        'engine.lie-detection',
      ],
    });
    for (const result of report.results) {
      expect(result.ok, `${result.id}: ${JSON.stringify(result.err)}`).toBe(true);
    }
    const lies = report.results.find((r) => r.id === 'engine.lie-detection')?.raw as {
      members: MemberCheck[];
      toStringNative: boolean;
      cleanFrameMismatches: string[];
    };
    for (const member of lies.members.filter((m) => m.present)) {
      expect(member.native, member.member).toBe(true);
    }
    expect(lies.toStringNative).toBe(true);
    // Playwright's WebKit screen emulation does not reach child frames, so a fresh about:blank
    // frame reports the real screen: J8 flags that emulation, nothing else may differ.
    expect(lies.cleanFrameMismatches.filter((name) => !name.startsWith('screen.'))).toEqual([]);
    // engine.errors is emulator class: a second run in the same page gives the same record. The
    // stack depth, which changes from run to run, is in the statistical engine.microbench.
    const errors = (run: RunReport) => run.results.find((r) => r.id === 'engine.errors')?.raw;
    const again = await harness.run({ ids: ['engine.errors'] });
    expect(errors(again)).toEqual(errors(report));
    const bench = report.results.find((r) => r.id === 'engine.microbench')?.raw as MicrobenchRaw;
    expect(bench.stackDepth).toBeGreaterThan(1000);
    await harness.expectClean();
  });

  test('time eleven animation frames in the window', async ({ harness }) => {
    await harness.open();
    // A loaded machine can hold the frames back past params.maxFrameWaitMs (null, as on a busy
    // page), and frames that resume after a pause can carry the same timestamp (0 ms apart).
    await expect(async () => {
      const report = await harness.run({ ids: ['engine.timers'] });
      const raw = report.results.find((r) => r.id === 'engine.timers')?.raw as TimersRaw;
      const intervals = raw.frameIntervalsMs;
      expect(intervals, JSON.stringify(intervals)).toHaveLength(10);
      for (const ms of intervals ?? []) {
        expect(typeof ms === 'number' && ms > 0, JSON.stringify(intervals)).toBe(true);
      }
    }).toPass({ timeout: 15_000 });
    await harness.expectClean();
  });

  test('compile no WebAssembly below research mode where the CSP forbids it', async ({
    harness,
    page,
  }) => {
    await harness.open();
    // A policy without 'wasm-unsafe-eval', as hardened sites send it. A blocked compile fires
    // securitypolicyviolation and reports to the site (Firefox also logs an error), even when the
    // CompileError is caught.
    const violations = await page.evaluateHandle(() => {
      const seen: string[] = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        seen.push(`${event.effectiveDirective} ${event.blockedURI}`);
      });
      const meta = document.createElement('meta');
      meta.httpEquiv = 'Content-Security-Policy';
      meta.content = "script-src 'self'";
      document.head.append(meta);
      return seen;
    });
    const report = await harness.run({ ids: ['engine.wasm'], consentTier: 'T1' });
    const result = report.results.find((r) => r.id === 'engine.wasm');
    expect(result?.ok, JSON.stringify(result?.err)).toBe(true);
    // Violation events are dispatched in a later task.
    await page.waitForTimeout(250);
    expect(await violations.jsonValue(), 'securitypolicyviolation events').toEqual([]);
    expect(result?.raw).toMatchObject({ relaxedRun: false, relaxed: null, relaxedError: null });
    await harness.expectClean();
    // Control: research mode does compile, and this policy blocks it.
    const research = await harness.run({ ids: ['engine.wasm'], consentTier: 'T4' });
    const raw = research.results.find((r) => r.id === 'engine.wasm')?.raw as WasmRaw;
    if (raw.features.includes('relaxed-simd')) {
      expect(raw).toMatchObject({ relaxedRun: true, relaxed: null });
      expect(raw.relaxedError?.name).toBe('CompileError');
    }
  });

  test('take the context snapshot in the window, workers and the sandboxed iframe', async ({
    harness,
  }) => {
    await harness.openCollect();
    const outcome = await harness.outcome();
    const results = snapshots(outcome.report?.results ?? []);
    const byScope = new Map(
      results.filter((r) => r.ok).map((r) => [(r.raw as Snapshot).globalScope, r.raw as Snapshot]),
    );
    expect([...byScope.keys()]).toEqual(
      expect.arrayContaining(['[object Window]', '[object DedicatedWorkerGlobalScope]']),
    );
    // Every requested context leaves a record: a snapshot or the error that prevented it.
    expect(results.map((r) => r.ctx)).toEqual(
      expect.arrayContaining(['window', 'worker', 'sharedworker', 'serviceworker', 'iframe']),
    );
    const window = byScope.get('[object Window]');
    for (const [scope, snapshot] of byScope) {
      expect(snapshot.hardwareConcurrency, scope).toBe(window?.hardwareConcurrency);
    }
    // Playwright's user-agent override reaches the page, its dedicated workers and frames, but
    // not Chromium's shared worker (it still says HeadlessChrome): exactly the inconsistency J7
    // exists to expose, so only the contexts the override covers are compared here.
    const dedicated = byScope.get('[object DedicatedWorkerGlobalScope]');
    expect(dedicated?.userAgent).toBe(window?.userAgent);
    await harness.expectClean();
  });

  test('detect a getter spoofed in the window only', async ({ harness, page }) => {
    // Test-only tampering, as an anti-detect extension would do it (never shipped: ADR 0004).
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', {
        get: () => 64,
        configurable: true,
        enumerable: true,
      });
    });
    await harness.openCollect();
    const outcome = await harness.outcome();
    const results = outcome.report?.results ?? [];
    const lies = results.find((r) => r.id === 'engine.lie-detection' && r.ctx === 'window')
      ?.raw as { members: MemberCheck[] };
    const spoofed = lies.members.find(
      (m) => m.member === 'Navigator.prototype.hardwareConcurrency',
    );
    expect(spoofed).toMatchObject({ present: true, native: false, foreignReceiver: 'no-error' });
    const window = snapshots(results).find((r) => r.ctx === 'window')?.raw as Snapshot;
    const worker = snapshots(results).find(
      (r) => r.ok && (r.raw as Snapshot).globalScope === '[object DedicatedWorkerGlobalScope]',
    )?.raw as Snapshot;
    expect(window.hardwareConcurrency).toBe(64);
    expect(worker.hardwareConcurrency).not.toBe(64);
  });
});
