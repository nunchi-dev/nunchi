# repro

Tooling that makes every Nunchi result reproducible ([ADR 0002](../docs/adr/0002-raw-evidence-first.md),
plan §6.7).

| Directory               | Purpose                                                                                           | Track  |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ------ |
| [`envs/`](envs)         | Environment specs (`schemas/env-spec.schema.json`) for pinned browsers, emulators and lab devices | W0, W6 |
| [`images/`](images)     | Container images that pin browser builds, fonts and software rendering                            | W6     |
| [`harness/`](harness)   | Loopback test page the runner loads: runs the SDK build under test or a pinned probe script       | W6     |
| [`probes/`](probes)     | Pinned third-party scripts (for example FingerprintJS v5) for class-A adapter golden vectors      | W6, W9 |
| [`python/`](python)     | `nunchi-repro`: the `nunchi` command (verify, recompute, diff, replay, run, golden, probe)        | W6     |
| [`replay/`](replay)     | Replaying stored payloads and network captures through ingest and the capture parsers             | W6     |
| [`simulate/`](simulate) | Synthetic-cohort simulator for load tests and visitor-linking experiments                         | W6     |
| [`fixtures/`](fixtures) | Lab and synthetic evidence bundles and golden fixtures (never visitor data)                       | W6     |

## Quick start

```sh
pnpm install && pnpm --filter @nunchi/sdk build        # the SDK build under test
cd repro/python && uv sync
uv run nunchi golden --env ../envs/chromium-linux-swiftshader.yaml --runs 3
uv run nunchi verify ../fixtures/bundles/lab-chromium-segments
uv run nunchi recompute --bundle ../fixtures/bundles/lab-chromium-segments
uv run nunchi replay --bundle ../fixtures/bundles/lab-chromium-segments
```

The first `golden` run builds the pinned image (a few minutes); later runs take about 25 seconds.

## Reproducibility classes

- `emulator`: regenerate the raw value bit-for-bit in an environment from `envs/`.
- `raw`: hardware-dependent or randomized; replay the stored record. Signals marked
  `goldenFixture` are still deterministic in the pinned lab environment.
- `statistical`: timing and behaviour; compare distributions.

The golden-fixture scope is the generated registry metadata (`goldenFixture`, 41 signals at
registry 0.3.0); signals without a collector yet are reported as pending.

Before the SDK runs, the harness loads Chromium's HRTF database at every sample rate a collector
declares in its registry params ([`harness/hrtf.js`](harness/hrtf.js)). Chromium can otherwise
hang the first offline render of an HRTF panner in a renderer, most often while other graphs
render, and `audio.offline.variants` then records a `panner-hrtf` timeout in some runs; once one
HRTF render has finished, later ones do not hang. If the preparation render itself hangs, the
runner replaces the page with one in a fresh renderer (at most three attempts) before anything is
collected. The preparation changes no sample: the variants record is the same with and without it.

## Scope

Replay and emulation serve Nunchi's own pipeline and tests only. The runner's browser has no
network and loads only its loopback test page; replayed payloads go to loopback ingest endpoints.
Nothing here presents stored or fabricated fingerprints to third-party sites
([ADR 0004](../docs/adr/0004-scope-guard.md)).
