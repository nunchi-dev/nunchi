/**
 * Which script measured a font, in Radar's build of the observer (review findings radar-r7-2 and
 * radar-r9-1): each script's families are reported, also when another script measured them before,
 * until a document has used up its lookups; calls past those are counted as not recorded.
 */

import { describe, expect, it } from 'vitest';
import type { ObserverBatch, ScriptRef } from '../../src/core/events.ts';
import type { Win } from '../../src/main-world/hooks.ts';
import { instrumentFonts } from '../../src/main-world/instrument/fonts.ts';
import { Recorder } from '../../src/main-world/recorder.ts';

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
    for (const times of [1, 25, 200, 300]) {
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

  it('find a script that measures one font after another did so all the time', () => {
    const page = observe();
    page.probe(ONE, 1, 49_940);
    page.probe(TWO, 60);
    expect([page.looked(), page.families(TWO), page.suppressed()]).toEqual([50_000, 60, 0]);
  });

  it('stop at a ceiling for the document, and count every call past it', () => {
    const page = observe();
    page.probe(ONE, 1, 50_000);
    expect([page.looked(), page.suppressed()]).toEqual([50_000, 0]);
    page.probe(TWO, 10, 3);
    expect([page.looked(), page.families(TWO), page.suppressed()]).toEqual([50_000, 0, 30]);
  });

  // Review finding extension-docs-r10-1.
  it('report each font once, however many there are', () => {
    class CanvasRenderingContext2D {
      #font = '';
      get font(): string {
        return this.#font;
      }
      set font(value: string) {
        this.#font = value;
      }
      measureText(_text: string): void {}
    }
    class FontFaceSet {
      check(_font: string): void {}
    }
    const batches: ObserverBatch[] = [];
    const win = {
      CanvasRenderingContext2D,
      FontFaceSet,
      performance: { now: () => 1 },
      setTimeout: () => 0,
      crypto: { getRandomValues: (bytes: Uint8Array) => bytes },
      addEventListener: () => {},
      location: { href: 'https://shop.example/' },
    } as unknown as Win;
    const transport = {
      send: (json: string) => {
        batches.push(JSON.parse(json) as ObserverBatch);
        return true;
      },
      retry: () => {},
    };
    const recorder = new Recorder(win, { transport, emitAllRequests: false, everyScript: true });
    instrumentFonts(win, recorder);
    const context = new CanvasRenderingContext2D();
    for (let i = 0; i < 2000; i++) {
      context.font = `12px "f${i}"`;
      context.measureText('m');
    }
    const set = new FontFaceSet();
    for (let n = 0; n < 100; n++) {
      for (let i = 0; i < 40; i++) set.check(`12px "f${i}"`);
    }
    recorder.flush();
    const calls = new Map<string, number>();
    for (const { api } of batches.flatMap((b) => b.events)) {
      calls.set(api, (calls.get(api) ?? 0) + 1);
    }
    expect([...calls]).toEqual([
      ['CanvasRenderingContext2D.measureText', 2000],
      ['FontFaceSet.check', 40],
    ]);
    expect(batches.map((b) => b.suppressed).filter((x) => x !== undefined)).toEqual([]);
  });
});
