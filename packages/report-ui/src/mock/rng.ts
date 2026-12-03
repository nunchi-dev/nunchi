// Deterministic pseudo-random numbers for sample data. Not for anything security-related.

export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Integer in [min, max]. */
  int(min: number, max: number): number;
  chance(probability: number): boolean;
  /** Lowercase hex string of the given length. */
  hex(length: number): string;
}

/** FNV-1a, 32 bit. */
export function seedFrom(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** MurmurHash3 finalizer: spreads small input differences over every bit. */
function mix32(value: number): number {
  let h = value;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Stable short hex label for a string (sample value labels). */
export function hashHex(text: string, length = 8): string {
  let out = '';
  for (let i = 0; out.length < length; i++)
    out += mix32(seedFrom(`${i}:${text}`))
      .toString(16)
      .padStart(8, '0');
  return out.slice(0, length);
}

/** mulberry32 generator. */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return {
    next,
    int,
    chance: (probability) => next() < probability,
    hex: (length) => {
      let out = '';
      while (out.length < length) out += int(0, 15).toString(16);
      return out;
    },
  };
}

/** Sampler for a Zipf distribution over ranks 0 … size−1 with exponent `s`. */
export function zipf(size: number, s: number): (rng: Rng) => number {
  const cdf: number[] = [];
  let acc = 0;
  for (let i = 0; i < size; i++) {
    acc += 1 / (i + 1) ** s;
    cdf.push(acc);
  }
  return (rng) => {
    const u = rng.next() * acc;
    let lo = 0;
    let hi = size - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((cdf[mid] ?? acc) < u) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
}
