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

export function isOsFamily(value: unknown): value is OsFamily {
  return typeof value === 'string' && (OS_FAMILIES as readonly string[]).includes(value);
}

export interface Dataset {
  readonly label: string;
  /** synthetic: simulator output; lab: operator devices; opt-in: visitors who contributed. */
  readonly origin: 'synthetic' | 'lab' | 'opt-in';
}

/** Time window the figures cover (dates, inclusive) and its length in days. */
export interface StatsWindow {
  readonly from: string;
  readonly to: string;
  readonly days: number;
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
   * unique when this signal is left out of the fingerprint; null for signals outside it.
   */
  readonly smr: number | null;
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

export interface RuleOsStats {
  readonly os: OsFamily;
  readonly hits: number;
  /** Units where the rule was not skipped: the denominator of the hit rate. */
  readonly evaluated: number;
  readonly sampleSize: number;
}

/** A consistency rule (plan §5.7) or indicator, with its frozen id (W5). */
export interface RuleStats {
  readonly ruleId: string;
  readonly severity: Severity;
  readonly byOs: readonly RuleOsStats[];
}

/** Rule parameter: `*Country` values are ISO 3166-1 alpha-2, `*Os` values an OS family. */
export type ParamValue = string | number | boolean | null | readonly string[] | readonly number[];

export interface ReportStats {
  readonly statsVersion: 1;
  readonly generatedAt: string;
  readonly registryVersion: string;
  /** sample: generated data, not the analysis store. */
  readonly source: 'live' | 'sample';
  readonly dataset: Dataset;
  /** Counting unit: one browser instance per window (docs/specs/dedup.md, layer 5). */
  readonly unit: 'browser-instance';
  readonly window: StatsWindow;
  /** Versions of the algorithms behind the figures, keyed by output. */
  readonly algorithms: Readonly<Record<string, string>>;
  /** Identifier the uniqueness figures refer to (plan §5.4). */
  readonly fingerprint: {
    readonly id: 'browserFP' | 'deviceFP' | 'networkFP';
    readonly algorithm: string;
  };
  /**
   * k-anonymity threshold (default 10): values seen fewer times fold into `otherCount`, and
   * per-OS rows whose sample is smaller are left out.
   */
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
  /** The verdict the hit feeds. */
  readonly kind: AnomalyKind;
  readonly ruleId: string;
  /** The specific contradiction, unique across rules. */
  readonly finding: string;
  readonly severity: Severity;
  readonly signals: readonly SignalId[];
  readonly params: Readonly<Record<string, ParamValue>>;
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

/** Pairs of two different browsers in a sample of this size: n(n − 1) / 2. */
export function pairCount(sampleSize: number): number {
  return (sampleSize * (sampleSize - 1)) / 2;
}

/**
 * 1 / Simpson, as W5's `simpsonOneIn`: two random browsers of the cohort share a value once in
 * this many pairs. A cohort figure, never the per-visitor "one in N" of the visitor report.
 *
 * null for an index of 0, as W5 returns None: no two browsers of the sample share the value, so
 * there is no "one in N" to state, only that none of the sample's pairs matched.
 */
export function simpsonOneIn(simpson: number): number | null {
  return simpson > 0 ? 1 / simpson : null;
}

/**
 * Collision entropy in bits, −log₂ Simpson: a linear scale for "one in N". An index of 0 has no
 * finite value: no pair of the sample matched, so the entropy is at least log₂ of the number of
 * pairs, the value that a single matching pair would have given. That bound is returned.
 */
export function collisionBits(simpson: number, sampleSize: number): number {
  if (simpson > 0) return -Math.log2(simpson);
  return Math.log2(Math.max(1, pairCount(sampleSize)));
}
