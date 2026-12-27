import type { BitInfo } from './types.js';

/**
 * The first version of the decoding algorithm. Its results stay recomputable: `decode(catalog,
 * hits, { algo: DECODE_ALGO_V1 })`.
 */
export const DECODE_ALGO_V1 = 'css-probe-bits-v1';

/**
 * Version 2 (issue #50): as version 1, and a measurement that loaded more than one interval reads
 * the interval that loaded last (`settled`).
 */
export const DECODE_ALGO_V2 = 'css-probe-bits-v2';

/** The latest version of the decoding algorithm; the Go server implements the same (cssprobe.Decode). */
export const DECODE_ALGO = DECODE_ALGO_V2;

/** The versions of the decoding algorithm that `decode` computes. */
export type DecodeAlgo = typeof DECODE_ALGO_V1 | typeof DECODE_ALGO_V2;

/** The bit set restored from the loads of one session (a derived, recomputable value). */
export interface DecodeResult {
  algo: DecodeAlgo;
  catalog: string;
  version: number;
  /** One character per catalog bit, `1` when its URL loaded. */
  bits: string;
  loaded: number;
  /** Every control bit loaded: the client applied the stylesheet and loads resources. */
  controlsLoaded: boolean;
  /** Canary bits that loaded although their conditions never hold. */
  canaryHits: string[];
  /** Every bit loaded. */
  allBits: boolean;
  /**
   * The page cut the loads off before they were over (issue #83): the SDK removes the probes after
   * a time limit and then loads the version's cut-off URL (`CUT_OFF_PATH`). A bit that did not load may then have been
   * cut off instead of false, so `values` holds only the probes whose URL loaded. Absent when the
   * loads were not cut off.
   */
  cutOff?: true;
  /** A canary loaded: the client loads URLs regardless of conditions, so the bits mean nothing. */
  preload: boolean;
  /**
   * Condition values of the probe bits whose control loaded (of a cut-off set, only those whose own
   * URL loaded too); absent when preloading was detected or no value was read.
   */
  values?: Record<string, boolean>;
  /**
   * Measurements (container groups, encoded one-hot) that loaded more than one interval, in
   * catalog order: the measured size changed while the client laid out the page, as when Firefox
   * settles a default font late (issue #50). In version 1 each loaded interval reads true in
   * `values`, and the measurement has no single value; version 2 reads the interval in `settled`.
   * Absent when no measurement did.
   */
  unstable?: string[];
  /**
   * Version 2 only: for each unstable measurement, the id of the interval that loaded last, in the
   * order of the hits (the order the server recorded the loads). A client loads an interval for
   * each layout pass that reaches it, so the last one is the interval of its final layout. That
   * interval reads true in `values` and the measurement's other intervals read false. Absent when
   * no measurement is unstable.
   */
  settled?: Record<string, string>;
  /** Loads of bits the catalog does not define. */
  unknownBits?: number[];
}

export interface DecodableCatalog {
  catalog: string;
  version: number;
  bits: BitInfo[];
}

/**
 * The path, below the stylesheet's `<prefix><nonce>[-<tag>]/<version>/`, that a page loads once
 * when it cut the probes' loads off: it takes the probes off the page before they were over, as
 * the SDK does after its time limit. The server records the load (`type: "cutoff"`), and decode()
 * then reads only the bits that loaded.
 */
export const CUT_OFF_PATH = 'cutoff';

export interface DecodeOptions {
  /** The loads were cut off: the cut-off URL of the catalog version loaded (`CUT_OFF_PATH`). */
  cutOff?: boolean | undefined;
  /** The version of the algorithm to compute; the latest (`DECODE_ALGO`) when absent. */
  algo?: DecodeAlgo | undefined;
}

/**
 * Restores the bit set from the bits whose URLs loaded, in the order they loaded (repetitions
 * allowed). A bit that did not load reads as a condition that does not hold (for `font-local`, an
 * installed font), unless the loads were cut off (`options.cutOff`): then its value is unknown and
 * left out. Version 1 reads the hits in any order; version 2 reads the order only to settle a
 * measurement that loaded more than one interval (`settled`).
 */
export function decode(
  catalog: DecodableCatalog,
  hits: Iterable<number>,
  options: DecodeOptions = {},
): DecodeResult {
  const algo = options.algo ?? DECODE_ALGO;
  if (algo !== DECODE_ALGO_V1 && algo !== DECODE_ALGO_V2) {
    throw new Error(`unknown decoding algorithm ${String(algo)}`);
  }
  const loaded = new Array<boolean>(catalog.bits.length).fill(false);
  // The position of each bit's last load among the hits (version 2 settles a measurement by it).
  const last = new Array<number>(catalog.bits.length).fill(-1);
  const unknown = new Set<number>();
  let position = 0;
  for (const h of hits) {
    if (Number.isInteger(h) && h >= 0 && h < loaded.length) {
      loaded[h] = true;
      last[h] = position;
    } else unknown.add(h);
    position++;
  }
  const byId = new Map(catalog.bits.map((b) => [b.id, b.bit]));
  const result: DecodeResult = {
    algo,
    catalog: catalog.catalog,
    version: catalog.version,
    bits: loaded.map((l) => (l ? '1' : '0')).join(''),
    loaded: loaded.filter(Boolean).length,
    controlsLoaded: true,
    canaryHits: [],
    allBits: loaded.every(Boolean),
    preload: false,
  };
  const cutOff = options.cutOff === true;
  if (cutOff) result.cutOff = true;
  for (const b of catalog.bits) {
    if (b.role === 'control') result.controlsLoaded &&= loaded[b.bit] === true;
    if (b.role === 'canary' && loaded[b.bit]) result.canaryHits.push(b.id);
  }
  result.preload = result.canaryHits.length > 0;
  if (!result.preload) {
    const values: Record<string, boolean> = {};
    // Loaded intervals per measurement, in the catalog order of each group's first bit.
    const intervals = new Map<string, number>();
    for (const b of catalog.bits) {
      const control = byId.get(b.control);
      if (b.role !== 'probe' || control === undefined || !loaded[control]) continue;
      if (cutOff && !loaded[b.bit]) continue;
      values[b.id] = loaded[b.bit] === b.onLoad;
      if (b.kind === 'container') {
        intervals.set(b.group, (intervals.get(b.group) ?? 0) + (loaded[b.bit] ? 1 : 0));
      }
    }
    // Before `unstable`, as in version 1's output: settling changes the same object.
    if (Object.keys(values).length > 0) result.values = values;
    const unstable = [...intervals].filter(([, n]) => n > 1).map(([group]) => group);
    if (unstable.length > 0) {
      result.unstable = unstable;
      if (algo === DECODE_ALGO_V2) result.settled = settle(catalog.bits, unstable, last, values);
    }
  }
  if (unknown.size > 0) result.unknownBits = [...unknown].sort((a, b) => a - b);
  return result;
}

/**
 * Version 2: for each unstable measurement, the interval whose last load came last, which then
 * reads true in `values` and the measurement's other intervals false.
 */
function settle(
  bits: readonly BitInfo[],
  unstable: readonly string[],
  last: readonly number[],
  values: Record<string, boolean>,
): Record<string, string> {
  const settled: Record<string, string> = {};
  for (const group of unstable) {
    const intervals = bits.filter(
      (b) => b.role === 'probe' && b.kind === 'container' && b.group === group,
    );
    let final: BitInfo | undefined;
    for (const b of intervals) {
      if ((last[b.bit] ?? -1) > (final === undefined ? -1 : (last[final.bit] ?? -1))) final = b;
    }
    if (final === undefined) continue;
    settled[group] = final.id;
    for (const b of intervals) if (b.id in values) values[b.id] = b === final;
  }
  return settled;
}

/**
 * A probe load parsed from a request path `<prefix><nonce>[-<tag>]/<version>/h/<bit>`. The capture
 * server (W4, #22) appends a channel tag to the nonce in CSS probe paths: a MAC that only the
 * server can make, so that a nonce seen elsewhere (in a DNS name or a TURN username) cannot be used
 * to load CSS probe URLs. The tag is verified by the server; this package only splits it off.
 */
export interface HitPath {
  /** The page nonce the load carried. */
  nonce: string;
  /** The channel tag after the nonce, when the path had one. */
  tag?: string;
  version: number;
  bit: number;
}

// Page nonces as the probes accept them: lowercase letters and digits in groups joined by single
// underscores, at most 63 characters (server/internal/probe.ValidNonce), optionally followed by a
// channel tag: `-` and 16 characters of RFC 4648 base32, lowercase, without padding.
const HIT_PATH =
  /\/([a-z0-9]+(?:_[a-z0-9]+)*)(?:-([a-z2-7]{16}))?\/(\d{1,6})\/h\/(0|[1-9]\d{0,5})$/;

/** Parses a probe load path; returns null for anything else. */
export function parseHitPath(path: string): HitPath | null {
  const m = HIT_PATH.exec(path);
  if (!m?.[1] || !m[3] || !m[4] || m[1].length > 63) return null;
  const hit: HitPath = { nonce: m[1], version: Number(m[3]), bit: Number(m[4]) };
  if (m[2]) hit.tag = m[2];
  return hit;
}
