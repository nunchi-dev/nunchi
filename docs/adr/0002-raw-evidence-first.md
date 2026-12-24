# ADR 0002: Raw evidence first, derived values recomputable

- Status: Accepted
- Date: 2026-12-02

## Context

Commercial fingerprinting scripts often hash values in the browser and send only the hashes.
Research on server-side commercial fingerprinting (WWW 2026) shows why this is a problem: a hash
hides the noise that privacy tools inject and prevents consistency checks between values. Hashes
also freeze today's normalization: when a browser changes a value's format, old evidence can no
longer be compared. Nunchi must let operators recompute, replay and audit every result.

## Decision

1. Every observation is stored losslessly as raw data in an evidence bundle
   ([spec](../specs/evidence-bundle.md)). Hashing happens on the server, never only in the client.
   Exception: values that grant access to the visitor's browser leave the page hashed (amended
   2026-12-17 by [ADR 0008](0008-capability-values.md)).
2. Derived values (hashes, fingerprints, identifiers, verdicts) are a cache: pure, versioned
   functions of the raw files. Each derivation algorithm carries a version such as `ja4-v1`.
3. Every registry entry declares a reproducibility class:
   - `emulator`: a pinned environment (`repro/envs/`) regenerates the raw value bit-for-bit;
   - `raw`: the value depends on hardware or is randomized, so the stored record is authoritative;
   - `statistical`: timing and behaviour, reproducible as distributions.
4. The repository provides the tooling to exercise all three: a replay harness that feeds stored
   network captures and payloads through the pipeline, pinned browser images and device emulators
   for regeneration, a synthetic-cohort simulator for linking experiments (offline only; amended
   2026-12-03 by [ADR 0007](0007-environment-emulator.md)), and a bundle diff tool.
5. Collection parameters that affect raw values (canvas scenes, audio graphs, probe strings) are
   part of the registry entry (`params`), not hidden in code.

## Consequences

- Storage grows: bundles keep PNGs, PCM buffers and packet captures. Retention policies and
  compression are required.
- Raw visitor data is personal data. Bundles are encrypted at rest, access-logged and retained for
  a bounded period; only lab and synthetic bundles may become public fixtures.
- Changing a derivation never requires re-collection: rerun the new algorithm over stored bundles.
- Bug reports can attach a lab bundle and be reproduced exactly.
