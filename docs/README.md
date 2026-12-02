# Nunchi documentation

## Specifications

- [Signal registry](specs/signal-registry.md): the fields of `registry/signals.yaml`, tiers,
  stability, reproducibility classes, versioning and validation rules.
- [Collect payload](specs/collect-payload.md): what the SDK posts to the ingest endpoint.
- [Evidence bundle](specs/evidence-bundle.md): lossless storage of every observation, the manifest,
  media types and the Merkle root.

## Architecture decision records

| ADR                                    | Title                                           | Status   |
| -------------------------------------- | ----------------------------------------------- | -------- |
| [0001](adr/0001-monorepo.md)           | One monorepo for every component                | Accepted |
| [0002](adr/0002-raw-evidence-first.md) | Raw evidence first, derived values recomputable | Accepted |
| [0003](adr/0003-license-apache-2.md)   | Apache License 2.0                              | Proposed |
| [0004](adr/0004-scope-guard.md)        | Scope guard: detection, not evasion             | Accepted |

## Plan and research

The project plan (Korean) and the research notes it cites are added under `docs/` in the
follow-up commit that imports them from the planning workspace.
