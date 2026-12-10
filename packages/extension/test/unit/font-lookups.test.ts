/**
 * Which script measured a font, in Radar's build of the observer (review findings radar-r7-2 and
 * radar-r9-1): each script's families are reported, also when another script measured them before,
 * however often, and calls that repeat what is known are not counted as lost.
 */

import { describe, expect, it } from 'vitest';
import type { ScriptRef } from '../../src/core/events.ts';
import type { Win } from '../../src/main-world/hooks.ts';
import { instrumentFonts } from '../../src/main-world/instrument/fonts.ts';
import type { Recorder } from '../../src/main-world/recorder.ts';

const ONE = 'https://one.example/fp.js';
const TWO = 'https://two.example/fp.js';

function observe() {
  class CanvasRenderingContext2D {
    #font = '';
    get font(): string {
      return this.#font;
    }
    set font(value: string) {
      this.#font = value;
    }
    measureText(_text: string): number {
      return this.#font.length;
    }
  }
  let caller = ONE;
  let looked = 0;
  let suppressed = 0;
  /** The families reported for each script. */
  const found = new Map<string, Set<string>>();
  const recorder = {
    everyScript: true,
    fontFamilies: new Set<string>(),
    recordIf: (
      _kind: string,
      _api: string,
      data: { family: string },
      keep: (script: ScriptRef | undefined) => boolean,
    ) => {
      looked += 1;
      if (!keep({ url: caller })) return;
      const families = found.get(caller) ?? new Set<string>();
      found.set(caller, families.add(data.family));
    },
    suppress: () => {
      suppressed += 1;
    },
  } as unknown as Recorder;
  instrumentFonts({ CanvasRenderingContext2D } as unknown as Win, recorder);
  const context = new CanvasRenderingContext2D();
  return {
    /** `script` measures text in `families` fonts, each `times` in a row. */
    probe: (script: string, families: number, times = 1, name = 'f') => {
      caller = script;
      for (let i = 0; i < families; i++) {
        context.font = `12px "${name}${i}"`;
        for (let n = 0; n < times; n++) context.measureText('m');
      }
    },
    families: (script: string) => found.get(script)?.size ?? 0,
    looked: () => looked,
    suppressed: () => suppressed,
  };
}

describe('font lookups', () => {
  it('report both of two scripts that measure the same fonts, however often', () => {
    for (const times of [1, 20, 25, 100]) {
      for (const [first, second] of [
        [ONE, TWO],
        [TWO, ONE],
      ] as const) {
        const page = observe();
        page.probe(first, 60, times);
        page.probe(second, 60);
        expect([page.families(first), page.families(second)], `${times} times`).toEqual([60, 60]);
        expect(page.suppressed()).toBe(0);
      }
    }
  });

  it('take a sample of a font measured all the time, and lose nothing of the others', () => {
    const page = observe();
    page.probe(ONE, 1, 100_000);
    expect(page.looked()).toBe(200 + Math.floor((100_000 - 200) / 16));
    expect(page.suppressed()).toBe(0);
    page.probe(TWO, 60, 1, 'other');
    expect(page.families(TWO)).toBe(60);
    // And find whoever else measures that one often enough.
    page.probe(TWO, 1, 16);
    expect(page.families(TWO)).toBe(61);
  });

  it('stop at a ceiling for the document, and count the calls that should have been looked up', () => {
    const page = observe();
    page.probe(ONE, 250, 200);
    expect(page.looked()).toBe(50_000);
    expect(page.suppressed()).toBe(0);
    page.probe(TWO, 10, 3, 'other');
    expect([page.looked(), page.families(TWO), page.suppressed()]).toEqual([50_000, 0, 30]);
    // Repeats of a known font are still no loss.
    page.probe(ONE, 1, 15);
    expect(page.suppressed()).toBe(30);
  });

  it('follow a bounded number of families', () => {
    const page = observe();
    page.probe(ONE, 2100);
    expect([page.families(ONE), page.suppressed()]).toEqual([2000, 100]);
  });
});
