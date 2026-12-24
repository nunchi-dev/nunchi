import { writeFileSync } from 'node:fs';
import type { PhaseTiming } from '../../../src/index.js';
import { expect, test } from '../harness.js';

// Phase timings of full page runs (plan §7.3 budgets: t0 < 30 ms, t1 < 400 ms p95; the P1
// completion criterion is t1 done within 1.5 s at p95). Runs every registered T1 collector with all
// execution contexts. The first run includes loading the SDK modules and starting the workers, so
// the median is asserted. The Playwright projects run this file alone, after all others. Set
// NUNCHI_TIMING_OUT to also write the numbers to JSON.
const RUNS = 5;

/**
 * Bound on the median t1 per engine. Chromium and Firefox are held to the P1 criterion's 1.5 s
 * (nunchi-dev/nunchi#63). Five runs give no 95th percentile, so the median stands in for it, and
 * the slowest run is logged. Since t1 stopped waiting for idle periods (#63), three CI runs of
 * this check measured medians of 0.69–1.10 s in Chromium and 0.88–1.13 s in Firefox (before:
 * 1.23–1.30 s and 1.24–1.33 s over 30 runs); the spread is the runners', not the code's: in the
 * Playwright image (v1.65.2, 4 cores) the same commits gave 1.20–1.60 s and 0.89–1.11 s, with no
 * commit consistently slower. Firefox's t1 cannot end before audio.speech-voices has waited 800 ms
 * for `voiceschanged`, which never fires on a Linux runner without voices, so a runner that
 * stretches the rest of its t1 by about 0.4–0.6 s would fail its bound. The retry absorbs a single
 * slow run.
 *
 * WebKit keeps a regression bound only: CI's Linux WebKit renders in software, and there
 * render.fonts, render.canvas2d and the WebGL collectors take 1.7–2.7 s together on the one main
 * thread (medians 2.0–3.1 s on CI, 2.5–3.3 s in the image). That does not say how Safari on a Mac
 * performs, which is still to be measured on real hardware.
 */
const T1_BOUND_MS: Readonly<Record<string, number>> = {
  chromium: 1500,
  firefox: 1500,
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
