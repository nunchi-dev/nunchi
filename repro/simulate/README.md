# Synthetic-cohort simulator _(placeholder, track W6)_

Generates synthetic visitors whose raw signals follow measured marginal and joint distributions,
emitted as `origin: synthetic` evidence bundles. Uses:

- load and soak tests of the capture server and ingest;
- visitor-linking experiments, such as measuring how many distinct synthetic fingerprints the
  matcher merges into one visitor;
- public demo datasets that contain no real-visitor data.
