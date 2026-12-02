import type { SignalId } from '@nunchi/sdk';

// Report statistics: the read model of the research dashboard, aggregated by the analysis track
// (W5) from the analysis store. Proposed in docs/proposals/W7-contract.md; the JSON Schema draft
// is report-stats.schema.json next to this file.

/** Operating-system families, as in `os.family` of schemas/env-spec.schema.json, plus other. */
export const OS_FAMILIES = [
  'windows',
  'macos',
  'linux',
  'android',
  'ios',
  'ipados',
  'chromeos',
  'other',
] as const;
export type OsFamily = (typeof OS_FAMILIES)[number];

export interface Dataset {
  readonly label: string;
  /** synthetic: simulator output; lab: operator devices; opt-in: visitors who contributed. */
  readonly origin: 'synthetic' | 'lab' | 'opt-in';
  readonly from: string;
  readonly to: string;
}

/** Uniqueness of the whole fingerprint within one operating-system cohort. */
export interface CohortStats {
  readonly os: OsFamily;
  /** Browsers counted, one per browser instance per 30 days (docs/specs/dedup.md). */
  readonly sampleSize: number;
  /** Share of browsers whose fingerprint is unique in the cohort. */
  readonly shareUnique: number;
  /** Unbiased Simpson index Σnᵢ(nᵢ−1)/N(N−1): chance that two random browsers match. */
  readonly simpson: number;
  readonly entropyBits: number;
}

export interface ValueCount {
  /** Display label of a value (shortened or hashed by the producer). */
  readonly label: string;
  readonly count: number;
}

export interface SignalOsStats {
  readonly os: OsFamily;
  /** Browsers for which the signal was collected. */
  readonly sampleSize: number;
  /** Collected successfully / attempted. */
  readonly successRate: number;
  readonly distinctValues: number;
  /** Share of browsers whose value of this signal is unique. */
  readonly shareUnique: number;
  readonly simpson: number;
  readonly entropyBits: number;
  /**
   * Single-measurement removal (plan §5.6): share of uniquely identified browsers that stop being
   * unique when this signal is left out of the fingerprint.
   */
  readonly smr: number;
  /** Most frequent values, each seen at least `minCount` times; the rest are in `otherCount`. */
  readonly topValues: readonly ValueCount[];
  readonly otherCount: number;
}

export interface SignalStats {
  readonly signal: SignalId;
  readonly byOs: readonly SignalOsStats[];
}

export type AnomalyKind = 'bot' | 'spoofing' | 'privacy';
export type Severity = 'info' | 'low' | 'medium' | 'high';

export interface RuleStats {
  readonly ruleId: string;
  readonly kind: AnomalyKind;
  readonly severity: Severity;
  readonly byOs: readonly {
    readonly os: OsFamily;
    readonly hits: number;
    readonly sampleSize: number;
  }[];
}

export interface ReportStats {
  readonly statsVersion: 1;
  readonly generatedAt: string;
  readonly registryVersion: string;
  /** sample: generated data, not the analysis store. */
  readonly source: 'live' | 'sample';
  readonly dataset: Dataset;
  /** Identifier the uniqueness figures refer to (plan §5.4). */
  readonly fingerprint: { readonly id: string; readonly algorithm: string };
  /** k-anonymity threshold for listed values. */
  readonly minCount: number;
  readonly cohorts: readonly CohortStats[];
  readonly signals: readonly SignalStats[];
  readonly rules: readonly RuleStats[];
}

export interface Anomaly {
  /** Pseudonymous session id; never an address. */
  readonly sessionId: string;
  readonly observedAt: string;
  readonly os: OsFamily;
  readonly browser: string;
  readonly kind: AnomalyKind;
  readonly ruleId: string;
  readonly severity: Severity;
  readonly signals: readonly SignalId[];
  readonly params: Readonly<Record<string, string | number | boolean>>;
  /** English explanation from the rule engine. */
  readonly summary: string;
}

export interface AnomalyQuery {
  readonly os?: OsFamily;
  readonly kind?: AnomalyKind;
  readonly severity?: Severity;
  readonly cursor?: string;
}

export interface AnomalyPage {
  readonly items: readonly Anomaly[];
  readonly next: string | null;
}

/** "One in N" for an index of coincidence (the inverse of the Simpson index). */
export function oneIn(simpson: number): number {
  return simpson > 0 ? 1 / simpson : Number.POSITIVE_INFINITY;
}

/** Collision entropy in bits, −log₂ Simpson: a linear scale for "one in N". */
export function collisionBits(simpson: number): number {
  return simpson > 0 ? -Math.log2(simpson) : 0;
}
