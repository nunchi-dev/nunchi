import type { Tier } from '../generated/signals.js';

const RANK: Readonly<Record<Tier, number>> = { T0: 0, T1: 1, T2: 2, T3: 3, T4: 4 };

export function tierRank(tier: Tier): number {
  return RANK[tier];
}

/** Whether a signal of `tier` may run when the visitor consented up to `consent`. */
export function isTierAllowed(tier: Tier, consent: Tier): boolean {
  return tierRank(tier) <= tierRank(consent);
}
