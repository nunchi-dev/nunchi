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
  /** A canary loaded: the client loads URLs regardless of conditions, so the bits mean nothing. */
  preload: boolean;
  /**
   * Condition values of the probe bits whose control loaded; absent when preloading was detected
   * or no control loaded.
   */
  values?: Record<string, boolean>;
  /** Loads of bits the catalog does not define. */
  unknownBits?: number[];
}

export interface DecodableCatalog {
  catalog: string;
  version: number;
  bits: BitInfo[];
}

/** Restores the bit set from the bits whose URLs loaded (any order, repetitions allowed). */
export function decode(catalog: DecodableCatalog, hits: Iterable<number>): DecodeResult {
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
  for (const b of catalog.bits) {
    if (b.role === 'control') result.controlsLoaded &&= loaded[b.bit] === true;
    if (b.role === 'canary' && loaded[b.bit]) result.canaryHits.push(b.id);
  }
  result.preload = result.canaryHits.length > 0;
  if (!result.preload) {
    const values: Record<string, boolean> = {};
    for (const b of catalog.bits) {
      const control = byId.get(b.control);
      if (b.role !== 'probe' || control === undefined || !loaded[control]) continue;
      values[b.id] = loaded[b.bit] === b.onLoad;
    }
    if (Object.keys(values).length > 0) result.values = values;
  }
  if (unknown.size > 0) result.unknownBits = [...unknown].sort((a, b) => a - b);
  return result;
}

/** A probe load parsed from a request path `<prefix><token>/<version>/h/<bit>`. */
export interface HitPath {
  token: string;
  version: number;
  bit: number;
}

const HIT_PATH = /\/([a-z2-7]{24})\/(\d{1,6})\/h\/(0|[1-9]\d{0,5})$/i;

/** Parses a probe load path; returns null for anything else. */
export function parseHitPath(path: string): HitPath | null {
  const m = HIT_PATH.exec(path);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return { token: m[1].toLowerCase(), version: Number(m[2]), bit: Number(m[3]) };
}
