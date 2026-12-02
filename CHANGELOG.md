# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Go 1.26 is the minimum supported version (`go 1.26.0` in `go.work` and `server/go.mod`): Go 1.25
  left upstream support with the Go 1.27 release, and current `golang.org/x` modules require newer
  toolchains. CI tests the latest 1.26 patch and the current stable release.
- License confirmed: Apache License 2.0 ([ADR 0003](docs/adr/0003-license-apache-2.md) accepted).

### Added

- Read models for the public demo and the research dashboard: `schemas/visitor-report.schema.json`
  (what `GET /v1/report` returns: network and browser layers, `verdicts-v1` with rule and finding
  ids, visitor uniqueness, service fingerprint adapters, the storage state with earlier
  contributions, and the layer-based re-visit result) and `schemas/report-stats.schema.json`
  (operator statistics with k-anonymity, and the anomaly list), with examples validated in CI.
  Specifications: [visitor report](docs/specs/visitor-report.md) and
  [demo API](docs/specs/demo-api.md) (public and operator endpoints, withdrawal and deletion
  through the visitor cookie, errors, CORS, CSRF and the demo's content security policy).
- Development workflow ([ADR 0006](docs/adr/0006-development-workflow.md), CONTRIBUTING.md):
  trunk-based branching with squash merges, Conventional Commit pull-request titles checked by the
  `pr-title` workflow, the aggregate `ci-ok` check for branch protection, per-component versioning
  and release conventions, contract-change and parallel-track rules.
- Project plan and research notes (Korean) under `docs/`.

- Monorepo skeleton: pnpm workspaces with Turborepo (TypeScript), a Go workspace (`server/`) and a
  uv-managed Python package (`analysis/`), with path-filtered CI jobs.
- Signal registry (`registry/signals.yaml`) covering all 80 catalog items, validated against
  `registry/signals.schema.json`, plus code generation of signal constants for TypeScript, Go and
  Python.
- JSON Schemas for the collect payload, the evidence-bundle manifest and emulator environment specs,
  with examples validated in CI.
- `@nunchi/sdk` core: collector contract, runner (consent and requirement gating, per-collector
  timeouts, error capture, timing, repeat-stability detection) and the `env.navigator` collector.
- Architecture decision records 0001–0004 and contract specifications under `docs/`.
- Duplicate-collection prevention ([ADR 0005](docs/adr/0005-dedup-layers.md),
  `docs/specs/dedup.md`): plan-request and collection-plan schemas; `payloadId`, `attempt`, `mode`,
  `planId` and `envDigest` in the collect payload; bundle `segments` and file `occurrences`; the
  runner's `only` option and the `plan` skip reason.
- Registry 0.2.0: `goldenFixture` (golden fixtures for deterministic `raw` signals) and `refresh`
  (re-collection rules with defaults by stability), exported by the generated constants.
- Contract limits: payload size limits (`PAYLOAD_LIMITS`), the `unsupported` skip reason with an
  optional `supports()` feature test on collectors, and `retainUntil` and `grantedPermissions` in
  the bundle manifest.
