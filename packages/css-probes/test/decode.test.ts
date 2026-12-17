import { describe, expect, it } from 'vitest';
import { CATALOG_V1 } from '../src/catalog-v1.js';
import { DECODE_ALGO_V1, DECODE_ALGO_V2, decode, parseHitPath } from '../src/decode.js';
import { catalogDocument } from '../src/generate.js';

const doc = catalogDocument(CATALOG_V1);
const bit = (id: string): number => {
  const b = doc.bits.find((x) => x.id === id);
  if (!b) throw new Error(`no bit ${id}`);
  return b.bit;
};

describe('decode', () => {
  it('reads condition values when the controls loaded', () => {
    const r = decode(doc, [
      bit('control.background'),
      bit('control.font'),
      bit('control.frame'),
      bit('media.prefers-color-scheme.dark'),
      bit('font.local.calibri'),
      bit('media.prefers-color-scheme.dark'),
    ]);
    expect(r).toMatchObject({
      algo: 'css-probe-bits-v2',
      catalog: 'nunchi-css',
      version: 1,
      loaded: 5,
      controlsLoaded: true,
      canaryHits: [],
      allBits: false,
      preload: false,
    });
    expect(r.bits).toHaveLength(doc.bits.length);
    expect(r.values?.['media.prefers-color-scheme.dark']).toBe(true);
    expect(r.values?.['media.prefers-color-scheme.light']).toBe(false);
    // A fallback load means the local font is missing; no load means it is installed.
    expect(r.values?.['font.local.calibri']).toBe(false);
    expect(r.values?.['font.local.arial']).toBe(true);
  });

  // Review round 3, css-probes-3: the scrollbar is measured in a frame with a control of its own.
  // A page that embeds the markup without the stylesheet URL loads neither, and the measurement is
  // left out instead of reading as no interval.
  it('leaves out the frame measurements when the frame control did not load', () => {
    const r = decode(doc, [bit('control.background'), bit('control.font'), bit('supports.has')]);
    expect(r.controlsLoaded).toBe(false);
    expect(r.values?.['supports.has']).toBe(true);
    expect(Object.keys(r.values ?? {}).some((id) => id.startsWith('measure.scrollbar.'))).toBe(
      false,
    );
    expect(r.values?.['measure.serif-ch.790-810']).toBe(false);
  });

  it('leaves out bits whose control did not load', () => {
    const r = decode(doc, [bit('control.background'), bit('supports.has')]);
    expect(r.controlsLoaded).toBe(false);
    expect(r.values?.['supports.has']).toBe(true);
    expect(r.values && 'font.local.arial' in r.values).toBe(false);
    expect(decode(doc, []).values).toBeUndefined();
  });

  it('flags unconditional preloading', () => {
    const all = decode(
      doc,
      doc.bits.map((b) => b.bit),
    );
    expect(all).toMatchObject({ allBits: true, preload: true });
    expect(all.canaryHits).toEqual([
      'canary.media.never',
      'canary.supports.never',
      'canary.container.never',
    ]);
    expect(all.values).toBeUndefined();
  });

  // Issue #50 and review round 3, css-probes-r3-1: a measurement that loaded two intervals has no
  // single value; decode() says so instead of returning two true intervals silently.
  it('reports measurements that loaded more than one interval (version 1)', () => {
    const r = decode(
      doc,
      [
        bit('control.background'),
        bit('control.font'),
        bit('control.frame'),
        bit('measure.monospace-ch.lt-850'),
        bit('measure.serif-ch.860-920'),
        bit('measure.serif-ch.790-810'),
        bit('measure.monospace-ch.850-900'),
        bit('measure.scrollbar.84-86'),
        bit('measure.serif-ch.790-810'),
      ],
      { algo: DECODE_ALGO_V1 },
    );
    expect(r.algo).toBe('css-probe-bits-v1');
    expect(r.unstable).toEqual(['measure.serif-ch', 'measure.monospace-ch']);
    expect(r.values?.['measure.serif-ch.790-810']).toBe(true);
    expect(r.values?.['measure.serif-ch.860-920']).toBe(true);
    expect(r.values?.['measure.scrollbar.84-86']).toBe(true);
    expect(r.settled).toBeUndefined();
    // Its keys keep their order from before version 2: `values`, then `unstable`.
    expect(Object.keys(r)).toEqual([
      'algo',
      'catalog',
      'version',
      'bits',
      'loaded',
      'controlsLoaded',
      'canaryHits',
      'allBits',
      'preload',
      'values',
      'unstable',
    ]);
    // One interval per measurement, or measurements whose control did not load: nothing to report.
    expect(
      decode(doc, [bit('control.background'), bit('measure.serif-ch.790-810')]).unstable,
    ).toBeUndefined();
    expect(
      decode(doc, [bit('measure.serif-ch.790-810'), bit('measure.serif-ch.860-920')]).unstable,
    ).toBeUndefined();
    // Under preloading every interval loads, and no value is read at all.
    const everything = doc.bits.map((b) => b.bit);
    expect(decode(doc, everything).unstable).toBeUndefined();
  });

  // Issue #50: Firefox lays a measurement out in another font before it settles its default font,
  // and loads an interval for each pass. Version 2 reads the interval that loaded last.
  it('settles a measurement on the interval that loaded last (version 2)', () => {
    const hits = [
      bit('control.background'),
      bit('control.font'),
      bit('control.frame'),
      bit('measure.monospace-ch.lt-850'),
      bit('measure.serif-ch.860-920'),
      bit('measure.serif-ch.790-810'),
      bit('measure.monospace-ch.850-900'),
      bit('measure.scrollbar.84-86'),
    ];
    const r = decode(doc, hits);
    expect(r.algo).toBe(DECODE_ALGO_V2);
    expect(r.unstable).toEqual(['measure.serif-ch', 'measure.monospace-ch']);
    expect(r.settled).toEqual({
      'measure.serif-ch': 'measure.serif-ch.790-810',
      'measure.monospace-ch': 'measure.monospace-ch.850-900',
    });
    expect(r.values?.['measure.serif-ch.790-810']).toBe(true);
    expect(r.values?.['measure.serif-ch.860-920']).toBe(false);
    expect(r.values?.['measure.monospace-ch.lt-850']).toBe(false);
    expect(r.values?.['measure.monospace-ch.850-900']).toBe(true);
    expect(r.values?.['measure.scrollbar.84-86']).toBe(true);
    // The bit string still holds every load.
    expect(r.bits).toBe(decode(doc, hits, { algo: DECODE_ALGO_V1 }).bits);
    // The order decides, and a repeated load counts where it last came.
    const repeated = decode(doc, [...hits, bit('measure.serif-ch.860-920')]);
    expect(repeated.settled?.['measure.serif-ch']).toBe('measure.serif-ch.860-920');
    expect(repeated.values?.['measure.serif-ch.790-810']).toBe(false);
    // The limit of reading the order: a document asks for an image once, so a layout that goes
    // back to the interval it left (790-810, 860-920, 790-810) reads as the one in between. The
    // measurement stays unstable, which tells that the value is not a sure one.
    const back = decode(doc, [
      bit('control.background'),
      bit('measure.serif-ch.790-810'),
      bit('measure.serif-ch.860-920'),
    ]);
    expect(back.settled?.['measure.serif-ch']).toBe('measure.serif-ch.860-920');
    expect(back.unstable).toEqual(['measure.serif-ch']);
    // Nothing unstable: the result is version 1's but for its algo.
    const stable = [bit('control.background'), bit('measure.serif-ch.790-810')];
    expect({ ...decode(doc, stable), algo: DECODE_ALGO_V1 }).toEqual(
      decode(doc, stable, { algo: DECODE_ALGO_V1 }),
    );
    // A cut-off set settles the same way; the intervals that did not load stay out.
    const cut = decode(doc, hits, { cutOff: true });
    expect(cut.settled?.['measure.serif-ch']).toBe('measure.serif-ch.790-810');
    expect(cut.values?.['measure.serif-ch.860-920']).toBe(false);
    expect(cut.values).not.toHaveProperty('measure.serif-ch.920-980');
  });

  it('refuses an algorithm it does not know', () => {
    expect(() => decode(doc, [], { algo: 'css-probe-bits-v9' as typeof DECODE_ALGO_V1 })).toThrow(
      /unknown decoding algorithm/,
    );
  });

  // Issue #83: the SDK takes the probes off the page after its time limit and loads the version's
  // cut-off URL. A bit that did not load may have been cut off, so its value is unknown.
  it('reads only the bits that loaded when the loads were cut off', () => {
    const hits = [
      bit('control.background'),
      bit('control.font'),
      bit('media.prefers-color-scheme.dark'),
      bit('font.local.calibri'),
      bit('measure.serif-ch.790-810'),
    ];
    const whole = decode(doc, hits);
    const cut = decode(doc, hits, { cutOff: true });
    expect(whole.cutOff).toBeUndefined();
    expect(cut).toMatchObject({ cutOff: true, bits: whole.bits, loaded: 5, controlsLoaded: false });
    expect(cut.values).toEqual({
      'media.prefers-color-scheme.dark': true,
      'font.local.calibri': false,
      'measure.serif-ch.790-810': true,
    });
    // Without the cut, every probe whose control loaded reads, the missing loads as false.
    expect(whole.values?.['media.prefers-color-scheme.light']).toBe(false);
    expect(whole.values?.['font.local.arial']).toBe(true);
    expect(decode(doc, hits, { cutOff: false })).toEqual(whole);
  });

  it('still reports what a cut-off set shows', () => {
    const twice = [
      bit('control.background'),
      bit('measure.serif-ch.790-810'),
      bit('measure.serif-ch.860-920'),
    ];
    expect(decode(doc, twice, { cutOff: true }).unstable).toEqual(['measure.serif-ch']);
    const all = decode(
      doc,
      doc.bits.map((b) => b.bit),
      { cutOff: true },
    );
    expect(all).toMatchObject({ cutOff: true, preload: true });
    expect(all.values).toBeUndefined();
    // Nothing loaded, nothing read.
    expect(decode(doc, [], { cutOff: true }).values).toBeUndefined();
  });

  it('reports loads outside the catalog', () => {
    expect(decode(doc, [0, 100000, -1, 1.5]).unknownBits).toEqual([-1, 1.5, 100000]);
  });
});

describe('parseHitPath', () => {
  it('parses probe loads', () => {
    expect(parseHitPath('/cp/n_0190f3a27c417c3e9a513f0c2b8e4d17/1/h/42')).toEqual({
      nonce: 'n_0190f3a27c417c3e9a513f0c2b8e4d17',
      version: 1,
      bit: 42,
    });
    for (const p of [
      '/cp/N_UPPER/1/h/2',
      '/cp/a__b/1/h/2',
      `/cp/${'a'.repeat(64)}/1/h/2`,
      '/cp/n_0190f3a27c417c3e9a513f0c2b8e4d17/1/s.css',
      '/cp/n_0190f3a27c417c3e9a513f0c2b8e4d17/1/h/02',
    ]) {
      expect(parseHitPath(p), p).toBeNull();
    }
  });

  // The capture server (#22) appends a channel tag to the nonce in CSS probe paths.
  it('splits the channel tag off the nonce', () => {
    expect(parseHitPath('/cp/n_0123456789abcdef0123456789abcdef-abcdefghijklmnop/1/h/3')).toEqual({
      nonce: 'n_0123456789abcdef0123456789abcdef',
      tag: 'abcdefghijklmnop',
      version: 1,
      bit: 3,
    });
    for (const p of [
      '/cp/n_0123456789abcdef0123456789abcdef-abcdefghijklmno/1/h/3', // 15 characters
      '/cp/n_0123456789abcdef0123456789abcdef-abcdefghijklmnopq/1/h/3', // 17 characters
      '/cp/n_0123456789abcdef0123456789abcdef-ABCDEFGHIJKLMNOP/1/h/3', // upper case
      '/cp/n_0123456789abcdef0123456789abcdef-abcdefghijklmn18/1/h/3', // not base32
      '/cp/n_0123456789abcdef0123456789abcdef-/1/h/3',
    ]) {
      expect(parseHitPath(p), p).toBeNull();
    }
  });
});
