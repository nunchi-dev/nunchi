# Nunchi

[![CI](https://github.com/nunchi-dev/nunchi/actions/workflows/ci.yml/badge.svg)](https://github.com/nunchi-dev/nunchi/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

> **Every client has a tell.**
> Open-source, every-layer client fingerprinting with raw, reproducible evidence.

**Status: pre-alpha.** Nothing here is production-ready. The parts run together on one machine,
with one of them started by hand:

- **Started with Docker Compose** ([`deploy`](deploy/README.md)): the capture server with the demo
  page. The page runs the browser SDK. The server captures the connection (TCP SYNs on Linux only),
  runs the STUN, HTTP/3 and CSS-only probes, seals an evidence bundle of each session and answers
  with a report.
- **Started by hand:** the analysis worker ([`analysis/docs/worker.md`](analysis/docs/worker.md)),
  which analyses the server's bundles. Until it runs, a report has no verdicts and no uniqueness.
- **Working on their own:** the reproducibility tools, the CSS-only probe generator, the detector
  extension and the Radar crawler. The research dashboard shows generated sample data by default,
  and so does the demo without a capture server.
- **Not in use:** the resolver probe, which is off until it has a DNS zone of its own, and the
  ClickHouse and PostgreSQL of the plan. The server keeps its evidence in files, and its sessions
  in Redis or in memory.

_Nunchi_ (눈치) is the Korean knack of reading a room: picking up what people don't say from the
smallest cues. Nunchi does the same for web clients. It collects every signal a browser and its
network stack give away, keeps the raw evidence, and turns it into explainable identifiers and
consistency verdicts.

## What it will do

- **Every layer.** TCP SYN, TLS ClientHello, HTTP/2 and HTTP/3 frames, header order and DNS on the
  server; rendering, audio, fonts, CSS, JavaScript-engine, media and hardware signals in the
  browser; CSS-only probes for clients without JavaScript; opt-in behavioural and permission-gated
  signals.
- **Raw and reproducible.** Every observation is stored losslessly in an evidence bundle. Every
  derived hash, fingerprint and verdict can be recomputed bit-for-bit, replayed through the
  pipeline, or regenerated in pinned emulators where the signal is software-determined.
- **Explainable.** Per-signal uniqueness (Simpson index, single-measurement removal) reported per
  operating system, stability over time, and cross-signal consistency rules that flag spoofing and
  automation.
- **Privacy by design.** Signals are tiered from T0 (passive, server-side) to T4 (research only).
  Permission-gated and research signals stay off unless the visitor consents.

## Repository map

| Path                                         | Contents                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [`packages/sdk`](packages/sdk)               | `@nunchi/sdk`: browser collection SDK (TypeScript)                                         |
| [`packages/css-probes`](packages/css-probes) | `@nunchi/css-probes`: CSS-only (No-JS) probe generator                                     |
| [`packages/demo`](packages/demo)             | public "see what sites see" demo                                                           |
| [`packages/report-ui`](packages/report-ui)   | research dashboard                                                                         |
| [`packages/extension`](packages/extension)   | fingerprinting and silent-audio detector extension (Chrome, Edge, Firefox)                 |
| [`server`](server)                           | Go capture front server: TCP/TLS/HTTP2/HTTP3 capture, STUN, DNS, ingest, evidence bundles  |
| [`analysis`](analysis)                       | Python: normalization, hash layers, uniqueness metrics, visitor linking, consistency rules |
| [`registry`](registry)                       | `signals.yaml`, the single source of truth for every signal                                |
| [`schemas`](schemas)                         | JSON Schemas for the collect payload, evidence-bundle manifest and environment specs       |
| [`repro`](repro)                             | environment specs, pinned browser images, replay harness, synthetic-cohort simulator       |
| [`radar`](radar)                             | site-scanning crawler                                                                      |
| [`deploy`](deploy)                           | local development stack (Docker Compose)                                                   |
| [`docs`](docs/README.md)                     | specifications, architecture decision records, plan and research notes                     |

## Development

Requirements: Node.js 22.12 or later (24 LTS recommended) with pnpm through Corepack, Go 1.26 or
later, and Python 3.11 or later with [uv](https://docs.astral.sh/uv/).

```sh
pnpm install
pnpm registry:validate   # schema, coverage and consistency checks for registry/signals.yaml
pnpm codegen             # regenerate signal constants for TypeScript, Go and Python
pnpm lint && pnpm typecheck && pnpm test
(cd server && go test ./...)
(cd analysis && uv sync && uv run pytest)
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for conventions and [docs/](docs/README.md) for the
specifications.

## Responsible use

Nunchi is built for fraud and bot defence, privacy research and transparency. It ships no feature
for injecting or spoofing fingerprints on third-party sites
([ADR 0004](docs/adr/0004-scope-guard.md)). Fingerprinting is regulated in many jurisdictions, for
example by the EU ePrivacy Directive and Korea's Personal Information Protection Act. Operators are
responsible for consent and lawful use.

## License

[Apache License 2.0](LICENSE) ([ADR 0003](docs/adr/0003-license-apache-2.md)). If you use Nunchi,
keep the license and the attribution notices in [NOTICE](NOTICE).
