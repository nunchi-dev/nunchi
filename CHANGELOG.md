# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- License confirmed: Apache License 2.0 ([ADR 0003](docs/adr/0003-license-apache-2.md) accepted).

### Added

- Capture server API specification (`docs/specs/server-api.md`): the collection and admin APIs,
  session credentials (public session id, secret cookie token), captures stored without
  credentials, the nonce chain (only an open nonce adds evidence), the admin listener's
  DNS-rebinding guard, the visitor cookie, retention and deletion, and problem-detail errors. The
  collect payload's `sid` is the public session id returned by `POST /session`.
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
