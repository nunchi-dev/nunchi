# Synthetic-cohort simulator _(placeholder, track W6)_

Generates synthetic visitors whose raw signals follow measured marginal and joint distributions,
emitted as `origin: synthetic` evidence bundles. It is the first implementation of the
environment emulator's `coherent` sampler, so its output stays in the offline pipeline
([ADR 0007](../../docs/adr/0007-environment-emulator.md)). Uses:

- visitor-linking experiments, such as measuring how many distinct synthetic fingerprints the
  matcher merges into one visitor;
- uniqueness estimates and detector evaluation before visitor data exists;
- aggregates (distributions, uniqueness curves) for demos and docs. Cohorts themselves are not
  published.

Load and soak tests of the capture server and ingest replay lab captures with the replay harness;
they do not use simulator output.
