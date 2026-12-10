# Synthetic-cohort simulator

Generates synthetic visitors whose raw signals follow declared marginal and joint distributions,
as collect payloads in the contract's shape and, on request, `origin: synthetic` evidence bundles.
It is the first implementation of the environment emulator's `coherent` sampler, so its output
stays in the offline pipeline ([ADR 0007](../../docs/adr/0007-environment-emulator.md)). Uses:

- visitor-linking experiments, such as measuring how many distinct synthetic fingerprints a
  matcher merges into one visitor (plan §10.2, the WWW '26 experiment);
- uniqueness estimates and detector evaluation before visitor data exists;
- aggregates (distributions, uniqueness curves) for demos and docs. Cohorts themselves are not
  published.

Load and soak tests of the capture server and ingest replay lab captures with the replay harness;
they do not use simulator output, and the tools that send payloads refuse synthetic bundles. The
simulator imports no browser runner, replay harness, HTTP or TLS client and no packet encoder, and
a test keeps it so.

```sh
cd repro/python
uv run nunchi simulate --spec ../simulate/cohorts/illustrative-desktop.yaml \
  --browsers 2000 --seed 7 --out /tmp/cohort [--bundles]
uv run nunchi linkage --cohort /tmp/cohort
```

`simulate` writes `payloads.jsonl` (one collect payload per visit, in time order, canonical JSON),
`truth.jsonl` (which synthetic browser produced each payload, and the changes it went through) and
`cohort.json` (seed, sizes, SHA-256 of the payloads). The output is a pure function of the spec,
the seed and the size: the generator uses its own SplitMix64 stream, so a cohort is
byte-identical on every platform and Python version.

`--bundles` also writes one `origin: synthetic` bundle per visit, holding the client part only: no
`network/` files and no `derived/network.json`. Network signals, if the simulator gains them,
follow ADR 0007: the parsed TLS ClientHello and HTTP/2 fields go into `network/signals.jsonl` as
raw records, and the JA3, JA4, PeetPrint and Akamai values are computed from those fields with the
capture path's functions, so `nunchi recompute` holds on synthetic bundles too. A p0f signature
and JA4T need a raw SYN packet, so synthetic bundles leave them out; no packet or other wire bytes
are ever generated. The tests keep the bundles client-only until then.

## Cohort specs (`cohorts/*.yaml`)

| Key                  | Meaning                                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `variables`          | Categorical variables sampled in order, with relative integer weights                                                                                                                          |
| `variables.X.given`  | Condition X on an earlier variable: one weight table per value of that variable                                                                                                                |
| `templates`          | Raw fields of a signal; mapping values are looked up as `<browser>/<os>`, `<browser>`, `<os>`, `*`; strings may use `{variable}`; `{ $js: undefined }` is a property the browser does not have |
| `visits`, `gapHours` | Visits per browser and hours between them (uniform ranges)                                                                                                                                     |
| `events`             | Per-visit probabilities of a browser update (major + 1), a language change and a screen change                                                                                                 |

Every event changes something: a language or screen change draws the new value from the other
values, with their relative weights, so the declared probabilities are the rates of real changes
and `truth.jsonl` never records a change that left the browser as it was. A `start` without a UTC
offset (a date, or a time without `Z`) means UTC, so the output never depends on the machine's
time zone.

The generated signals are `env.navigator` 2, `env.screen` 2 (a maximized window on one screen) and
`env.hardware` 1, in the raw versions that the SDK writes and the adapters read. A test fails when
the registry has a newer one, until the simulator writes its shape. `illustrative-desktop.yaml`
uses made-up weights: it exercises the tooling and the matchers, and says nothing about real
populations. Measured marginals (for example from the Mozilla CCS 2026 appendix) go into new spec
files with their source.

## Linkage experiments

`nunchi linkage` scores matchers against the ground truth: pairwise precision and recall of the
links a matcher implies, the share of browsers merged with another browser (false merges) or
split over several keys, and the share of distinct exact fingerprints merged with another one.

| Matcher              | Key                                                                         |
| -------------------- | --------------------------------------------------------------------------- |
| `exact`              | SHA-256 over every raw value (the exact-hash baseline)                      |
| `version-agnostic`   | The same with version numbers masked: survives browser updates, merges more |
| `analysis-browserfp` | The analysis package's L2 browser fingerprint (track W5), when installed    |

Visitor matching from track W5 plugs in the same way once it lands (a `keys(payloads)` function).
