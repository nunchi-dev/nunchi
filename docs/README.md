# Nunchi documentation

## Specifications

- [Signal registry](specs/signal-registry.md): the fields of `registry/signals.yaml`, tiers,
  stability, reproducibility classes, versioning and validation rules.
- [Collect payload](specs/collect-payload.md): what the SDK posts to the ingest endpoint.
- [Evidence bundle](specs/evidence-bundle.md): lossless storage of every observation, the manifest,
  media types and the Merkle root.
- [Duplicate-collection prevention](specs/dedup.md): collection plans, cross-tab single flight,
  idempotent transport, content-addressed storage and the unit of counting.
- [Capture server API](specs/server-api.md): the collection, demo and admin APIs of
  `nunchi-server`, session credentials and nonces, retention and deletion, and errors.
- [Visitor report](specs/visitor-report.md): what the demo shows visitors about their own session:
  network and browser layers, verdicts with evidence, uniqueness and service fingerprints.
- [Demo API](specs/demo-api.md): the demo's endpoints, the operators' statistics and anomaly
  endpoints, errors, CORS, CSRF and CSP.

## Operations

- [Releasing](releasing.md): release tags, the dry run, SBOMs, signatures and provenance, how to
  verify a release, and turning publishing on.

## Architecture decision records

| ADR                                      | Title                                           | Status   |
| ---------------------------------------- | ----------------------------------------------- | -------- |
| [0001](adr/0001-monorepo.md)             | One monorepo for every component                | Accepted |
| [0002](adr/0002-raw-evidence-first.md)   | Raw evidence first, derived values recomputable | Accepted |
| [0003](adr/0003-license-apache-2.md)     | Apache License 2.0                              | Accepted |
| [0004](adr/0004-scope-guard.md)          | Scope guard: detection, not evasion             | Accepted |
| [0005](adr/0005-dedup-layers.md)         | Layered duplicate-collection prevention         | Accepted |
| [0006](adr/0006-development-workflow.md) | Development workflow                            | Accepted |
| [0007](adr/0007-environment-emulator.md) | Environment emulator: offline, no serializers   | Accepted |
| [0008](adr/0008-capability-values.md)    | Values that grant access leave the page hashed  | Accepted |

## Plan and research

- [Project plan](plan.md) (Korean): signal catalog with the raw data each technique needs,
  architecture, reproducibility, duplicate-collection prevention, service fingerprint adapters, the
  offline environment emulator, parallel tracks and roadmap.
- [Research notes](research/README.md) (Korean): per-source findings, figures, conflicts between
  sources, reading method and confidence labels.
