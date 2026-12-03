import { writeFileSync } from 'node:fs';
import type { PhaseTiming } from '../../../src/index.js';
import { expect, test } from '../harness.js';

// Phase timings of full page runs (plan §7.3 budgets: t0 < 30 ms, t1 < 400 ms p95; the P1
// completion criterion is t1 done within 1.5 s at p95). Runs every registered T1 collector with
// all execution contexts. The first run includes loading the SDK modules and starting the
// workers, so the median is asserted. Set NUNCHI_TIMING_OUT to also write the numbers to JSON.
const RUNS = 5;

test('measure t0 and t1 of full collection runs', async ({ harness, page, browserName }) => {
  test.setTimeout(120_000);
  const samples: PhaseTiming[][] = [];
  for (let run = 0; run < RUNS; run++) {
    await harness.openCollect({ sid: `${harness.sid}_${run}`, contexts: 'on' });
    const outcome = await harness.outcome();
    expect(outcome.status).toBe('sent');
    samples.push([...(outcome.report?.phases ?? [])]);
    // Bounded: a page that does not leave is leave.spec.ts's finding, not two minutes of this test.
    await page.goto('about:blank', { timeout: 20_000 });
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
  if (process.env.NUNCHI_TIMING_OUT) {
    writeFileSync(`${process.env.NUNCHI_TIMING_OUT}.${browserName}.json`, JSON.stringify(summary));
  }
  expect(summary.t1.median).toBeLessThan(1500);
});
