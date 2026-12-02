# repro

Tooling that makes every Nunchi result reproducible ([ADR 0002](../docs/adr/0002-raw-evidence-first.md)).

| Directory               | Purpose                                                                                           | Track  |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ------ |
| [`envs/`](envs)         | Environment specs (`schemas/env-spec.schema.json`) for pinned browsers, emulators and lab devices | W0, W6 |
| [`images/`](images)     | Container images that pin browser builds, fonts and software rendering                            | W6     |
| [`replay/`](replay)     | Replays stored network captures and payloads through the capture parsers and ingest               | W6     |
| [`simulate/`](simulate) | Synthetic-cohort simulator for load tests and visitor-linking experiments                         | W6     |
| `fixtures/`             | Lab and synthetic evidence bundles used as golden fixtures (never visitor data)                   | W6     |

## Reproducibility classes

- `emulator`: regenerate the raw value bit-for-bit in an environment from `envs/`.
- `raw`: hardware-dependent or randomized; replay the stored record.
- `statistical`: timing and behaviour; compare distributions.

## Scope

Replay and emulation serve Nunchi's own pipeline and tests only. Nothing here presents stored or
fabricated fingerprints to third-party sites ([ADR 0004](../docs/adr/0004-scope-guard.md)).
