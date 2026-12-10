import { writeFileSync } from 'node:fs';
import type { PhaseTiming } from '../../../src/index.js';
import { expect, test } from '../harness.js';

// Phase timings of full page runs (plan §7.3 budgets: t0 < 30 ms, t1 < 400 ms p95; the P1
// completion criterion is t1 done within 1.5 s at p95). CI only guards against regressions: the P1
// criterion still stands and is measured on real hardware (nunchi-dev/nunchi#63). Runs every
// registered T1 collector with all execution contexts. The first run includes loading the SDK
// modules and starting the workers, so the median is asserted. The Playwright projects run this
// file alone, after all others. Set NUNCHI_TIMING_OUT to also write the numbers to JSON.
const RUNS = 5;

/**
 * Regression bound on the median t1 per engine, not the P1 criterion. CI's runners render in
 * software, and one of them can be a third slower than another. With the collectors of #33 to #35,
 * CI measured medians of 1.25–1.5 s in Chromium, 1.25–1.6 s in Firefox and 2.6–4.1 s in WebKit, and
 * on its slowest runner 1.7, 1.9 and 4.9 s.
 */
const T1_BOUND_MS: Readonly<Record<string, number>> = {
  chromium: 2500,
  firefox: 2800,
  webkit: 6500,
};

test('measure t0 and t1 of full collection runs', async ({
  harness,
  page,
  context,
  browserName,
}) => {
  test.setTimeout(120_000);
  const samples: PhaseTiming[][] = [];
  /** Per run, the slowest collectors of phase t1: `[id@context, ms]`, to tell what a slow t1 waited for. */
  const slowest: [string, number][][] = [];
  for (let run = 0; run < RUNS; run++) {
    // A fresh tab per run: a measurement does not wait for the previous page to leave, which is
    // leave.spec.ts's subject.
    const tab = run === 0 ? page : await context.newPage();
    await harness.openCollect({ sid: `${harness.sid}_${run}`, contexts: 'on' }, tab);
    const outcome = await harness.outcome(tab);
    expect(outcome.status).toBe('sent');
    samples.push([...(outcome.report?.phases ?? [])]);
    const results = outcome.report?.results ?? [];
    const t1 = await tab.evaluate(
      (ids) =>
        ids.map((id) => {
          const sdk = window.__nunchiSdk;
          const collector = sdk?.collectors.find((candidate) => candidate.id === id);
          return collector !== undefined && sdk?.phaseOf(collector) === 't1';
        }),
      results.map((result) => result.id),
    );
    slowest.push(
      results
        .filter((_, i) => t1[i])
        .map((result): [string, number] => [`${result.id}@${result.ctx}`, Math.round(result.ms)])
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5),
    );
  }
  const stats = (phase: string) => {
    const values = samples
      .map((phases) => phases.find((p) => p.phase === phase)?.ms)
      .filter((v): v is number => typeof v === 'number')
      .sort((a, b) => a - b);
    return {
      min: values[0],
      median: values[Math.floor(values.length / 2)],
      max: values[values.length - 1],
    };
  };
  const summary = {
    browser: browserName,
    runs: RUNS,
    t0: stats('t0'),
    t1: stats('t1'),
    t2: stats('t2'),
  };
  console.log(`timing ${JSON.stringify(summary)}`);
  console.log(`timing slowest t1 collectors ${browserName} ${JSON.stringify(slowest)}`);
  if (process.env.NUNCHI_TIMING_OUT) {
    writeFileSync(`${process.env.NUNCHI_TIMING_OUT}.${browserName}.json`, JSON.stringify(summary));
  }
  expect(summary.t1.median).toBeLessThan(T1_BOUND_MS[browserName] ?? 2500);
});
