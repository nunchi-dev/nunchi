# ADR 0001: One monorepo for every component

- Status: Accepted
- Date: 2026-12-02

## Context

Nunchi spans a browser SDK (TypeScript), a capture server (Go), an analysis package (Python), CSS
probes, a demo, a dashboard, a browser extension, reproducibility tooling and documentation. All
of them share one contract: the signal registry and the payload and evidence-bundle schemas. A
change to a signal usually touches the collector, the server, the analysis and the docs at once.
Reproducibility requires that one identifier pins the exact version of every component that
produced a piece of evidence.

## Decision

- Keep every component in one repository.
- TypeScript packages use pnpm workspaces with Turborepo; Go uses a workspace (`go.work`) rooted at
  `server/`; Python uses uv in `analysis/`.
- `registry/signals.yaml` and `schemas/` are the single source of truth. `scripts/codegen.mjs`
  generates constants for all three languages and CI fails when they are stale.
- CI jobs are path-filtered so that each language only runs when its paths or the shared contracts
  change.
- Packages are still released independently (npm, Go module, PyPI, container images).

## Consequences

- One commit hash identifies the SDK, server and analysis versions behind any evidence bundle.
- Contract changes are atomic and reviewed in one place.
- Stars, issues and discussions concentrate in one repository, which matters for adoption.
- Contributors may need three toolchains; per-area docs and path-filtered CI keep the cost low,
  and a dev container can be added later.
