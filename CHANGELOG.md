# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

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
