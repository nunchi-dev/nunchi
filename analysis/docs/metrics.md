# Uniqueness metrics and the unit of counting

`nunchi_analysis.metrics` implements the evaluation of plan §5.6 and deduplication layer 5 of
[dedup.md](../../docs/specs/dedup.md). Every function is deterministic; the algorithm ids below
appear in every report.

## Population and fingerprint

- A **unit** is a browser instance (below). Each unit contributes one **record**: a mapping from
  measurement names to hashable values, for example L1 signal hashes or single normalized fields.
- The **fingerprint** of a measurement set `S` is the tuple of a record's values for `S`. A missing
  measurement is the value `None`, shared by every record that lacks it (exact-hash semantics).
- `N` is the number of units, `nᵢ` the size of cohort `i` (units sharing a fingerprint), `n_f(u)` the
  size of unit `u`'s cohort.

## Single-fingerprint statistics (`uniqueness-v2`)

| Statistic          | Definition                                                     |
| ------------------ | -------------------------------------------------------------- |
| Share unique       | `#{u : n_f(u) = 1} / N`                                        |
| Simpson index      | `D = Σᵢ nᵢ(nᵢ − 1) / (N(N − 1))`, undefined for `N < 2`        |
| Simpson one-in     | `simpsonOneIn = 1 / D`: a random pair matches once in that many pairs |
| Shannon entropy    | `H = −Σᵢ (nᵢ/N) log₂(nᵢ/N)` bits                               |
| Normalized entropy | `H / log₂ N`, undefined for `N < 2`                            |
| Surprisal of `u`   | `−log₂(n_f(u) / N)` bits                                       |
| Cohorts            | `{cohort size: number of cohorts}`                             |

`uniqueness-v1`, still available (`uniqueness(values, "uniqueness-v1")`), differs in the last
digit of the two entropies: it adds floats as Python's `sum()` does, which changed in Python 3.12,
and takes the host's logarithms. Version 2 computes them in decimal arithmetic and rounds once, so
every host and Python version gives the same digits.

**Simpson index.** Mozilla's paper does not say whether it uses the plug-in estimate `Σ pᵢ²` or the
unbiased estimator. Nunchi uses the **unbiased estimator** `Σ nᵢ(nᵢ − 1) / (N(N − 1))`: the
probability that two *distinct* units drawn at random share a fingerprint. The plug-in estimate
counts a unit paired with itself and is biased upwards by about `1/N` on small samples. Example:
cohorts `{2, 1, 1}` give `D = 2/12 = 0.1667` (plug-in: `6/16 = 0.375`).

## Measurement sets

- **SMR** (`smr-v1`, single-measurement removal): with `U(S)` the units unique under `S` and `M` the
  full measurement set, `SMR(m) = |U(M) \ U(M \ {m})| / |U(M)|`, the share of unique units that stop
  being unique when `m` is left out. Undefined when `U(M)` is empty.
- **Cumulative uniqueness curve** (`greedy-curve-v1`): rank 1 is the measurement that alone makes the
  most units unique; each next rank adds the measurement that makes the most additional units unique
  (ties: the measurement listed first). Units unique under `S` stay unique under any superset, so
  only the others are refined.
- **Within groups**: with a grouping (the OS), uniqueness is counted inside each group. The overall
  share then equals the population-weighted average of per-group shares, Mozilla's convention for
  its four-OS figures.

Both computations are exact: values are factorized to integer codes and partitions are refined one
measurement at a time (SMR uses prefix and suffix partitions), so the cost is linear in units times
measurements per curve step.

## Sample-size curve (`subsample-splitmix64-v1`)

Uniqueness falls as the sample grows (Mozilla: stable only above about four million browsers), so
reports show it per sample size. For each size `n < N`, `R` simple random samples are drawn without
replacement; the full population is one sample. Each point gives the mean share unique, a
nearest-rank percentile interval (default 95 %) and the mean Simpson index.

Randomness is specified for reproduction in any language: SplitMix64 (seed 0 gives
`e220a8397b1dcdaf, 6e789e6aa1b965f4, 06c45d188009454f`), bounded integers by rejection
(`limit = 2⁶⁴ − 2⁶⁴ mod bound`), and a sparse partial Fisher-Yates shuffle. Replicate `r` of size `n`
is seeded with `seed + 0x9E3779B97F4A7C15 · (n · 1000003 + r) mod 2⁶⁴`.

## Unit of counting (`units-browser-instance-v1`)

- One **browser instance** is the observations of its sessions and of its first-party stored
  identifier, transitively (dedup.md §5: the stored identifier when present, otherwise the linked
  `visitorId`). A `visitorId` comes from fuzzy matching, which links distinct browsers whose
  fingerprints collide, so it never joins an instance that holds a stored identifier (ADR
  0005); it only joins instances without one (cookies blocked, private mode, no opt-in). A
  browser that cleared its cookie is counted twice. `stored_id` is the identifier the browser
  holds in that session, including the session in which the server issued it: the opt-in
  session belongs to the visitor's stored identifier like every later one, so a visitor who
  contributes again on a later visit is one unit. A session in which the cookie was replaced
  held two identifiers (`other_stored_ids` names the further ones); a cookie token is proof and
  not a guess, so they are one instance. `stored_ids_from_audit(raw)` reads both from the
  session's `storage.persistence-audit` server record: `firstPartyId` (the identifier the
  browser holds when the session ends) and `otherFirstPartyIds` (the others the session saw,
  left out when there is none). The key is
  `stored:<id>` when the instance holds a stored identifier, else `visitor:<id>`, else
  `session:<id>` (smallest id each).
- The reporting **window** is `window_days` whole UTC days ending with the date `to`, both
  inclusive (from `from` 00:00Z up to the start of the day after `to`), 30 by default: the
  `window {from, to, days}` of the report schemas. `to` defaults to the UTC date of the latest
  observation; the latest complete window ends the day before the report is made.
- Traffic flagged as **automation** is separated first; each pool selects per unit its latest
  **full** observation in the window (ties: session id, then payload id). A full observation
  describes the whole browser (a `full` payload, or a `delta` merged onto the stored state by the
  pipeline). Units seen only through partial observations are counted as
  `unitsWithoutFullObservation` and left out.
- Consequence: repeated visits by the same browser, duplicate payloads and earlier observations
  never change the statistics; only the browser's latest full state in the window counts. The
  sample-size curve draws its subsamples from the units ordered by fingerprint (type, then
  value), so it depends on the multiset of fingerprints alone: renaming a unit or revisiting in
  a new session with the same state does not change it either.

## Reports

`population_report(observations, measurements, …)` returns a `PopulationReport` whose `as_dict()`
always states the unit, the window and the sample sizes:

```json
{
  "unit": "browser-instance",
  "sampleSize": 1520,
  "selection": { "window": { "from": "2026-11-02", "to": "2026-12-01", "days": 30 },
                 "observationsInWindow": 4210, "unitsWithoutFullObservation": 12, "…": "…" },
  "overall": { "sampleSize": 1520, "uniqueness": { "…": "…" }, "smr": { "fonts": { "…": "…" } } },
  "byOs": { "windows": { "sampleSize": 830, "…": "…" }, "macos": { "…": "…" } },
  "automation": { "sampleSize": 37, "uniqueness": { "…": "…" } },
  "measurements": ["fonts", "webglRenderer", "…"],
  "algorithms": { "units": "units-browser-instance-v1", "uniqueness": "uniqueness-v2", "…": "…" }
}
```

`overall` counts uniqueness within each OS; `byOs` reports each OS on its own. Cohorts are the
env-spec OS families `windows macos linux android ios ipados chromeos`; any other or missing OS label
is grouped as `other`. Automation never enters `overall` or `byOs`.

## Visitor uniqueness (`visitor-uniqueness-v1`)

`visitor_uniqueness(visitor, units, fingerprint=…, os=…, signals=…, exclude_unit=…)` gives the
visitor report's `uniqueness` figures against the units of one window:

- cohort: the visitor's OS family (as above);
- `sampleSize` N: browser instances in the cohort; `matches` k: those with exactly the visitor's
  fingerprint. Both leave out the visitor's own instance (`exclude_unit`) when it is in the
  dataset. Its key comes from `UnitSelection.key_of(stored_id=…, session_id=…)`: an instance
  can hold several identifiers and is named after the smallest, so the key cannot be built
  from the identifier the visitor holds;
- `oneIn = (N + 1) / (k + 1)`: counting the visitor, one browser in that many shares the
  fingerprint. The value is exact; rounding is for display. It is a per-visitor figure and differs
  from `simpsonOneIn`, which describes random pairs of the population;
- `rarestSignals`: the same figure for each requested signal on its own (for example the L1 hash
  of each registry signal), rarest first, ties by signal id.
