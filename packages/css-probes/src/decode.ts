import type { BitInfo } from './types.js';

/** Version of the decoding algorithm; the Go server implements the same (cssprobe.Decode). */
export const DECODE_ALGO = 'css-probe-bits-v1';

/** The bit set restored from the loads of one session (a derived, recomputable value). */
export interface DecodeResult {
  algo: typeof DECODE_ALGO;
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
   * catalog order. Each loaded interval still reads true in `values`, but the measurement has no
   * single value: the measured size changed while the client laid out the page, as when Firefox
   * settles a default font late (issue #50). Absent when no measurement did.
   */
  unstable?: string[];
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
}

/**
 * Restores the bit set from the bits whose URLs loaded (any order, repetitions allowed). A bit that
 * did not load reads as a condition that does not hold (for `font-local`, an installed font),
 * unless the loads were cut off (`options.cutOff`): then its value is unknown and left out.
 */
export function decode(
  catalog: DecodableCatalog,
  hits: Iterable<number>,
  options: DecodeOptions = {},
): DecodeResult {
  const loaded = new Array<boolean>(catalog.bits.length).fill(false);
  const unknown = new Set<number>();
  for (const h of hits) {
    if (Number.isInteger(h) && h >= 0 && h < loaded.length) loaded[h] = true;
    else unknown.add(h);
  }
  const byId = new Map(catalog.bits.map((b) => [b.id, b.bit]));
  const result: DecodeResult = {
    algo: DECODE_ALGO,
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
    if (Object.keys(values).length > 0) result.values = values;
    const unstable = [...intervals].filter(([, n]) => n > 1).map(([group]) => group);
    if (unstable.length > 0) result.unstable = unstable;
  }
  if (unknown.size > 0) result.unknownBits = [...unknown].sort((a, b) => a - b);
  return result;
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
