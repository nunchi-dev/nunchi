# Signal registry specification

`registry/signals.yaml` declares every signal Nunchi collects. It is validated against
`registry/signals.schema.json` and by `scripts/validate-registry.mjs`. Code constants for
TypeScript, Go and Python are generated from it by `scripts/codegen.mjs`.

## Entry fields

| Field           | Required | Meaning                                                                                                                                  |
| --------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `id`            | yes      | Stable dotted identifier, e.g. `audio.offline.compressor`. Never reused.                                                                 |
| `catalogRef`    | yes      | Catalog item in the plan (section 4), e.g. `A1`. Exactly one entry per item.                                                             |
| `title`         | yes      | Human-readable name.                                                                                                                     |
| `version`       | yes      | Bump whenever the collection logic or the raw shape changes.                                                                             |
| `status`        | yes      | `planned`, `implemented`, `research` (T4 experiments) or `excluded` (documented only).                                                   |
| `tier`          | yes      | Consent tier, see below.                                                                                                                 |
| `category`      | yes      | Must match the catalog prefix (N network, B env, C css, R render, A audio, M media, J engine, H hardware, S storage, E ext, K behavior). |
| `stability`     | yes      | `S` hardware/OS level, `M` changes with browser version or settings, `V` volatile.                                                       |
| `repro`         | yes      | Reproducibility class, see below.                                                                                                        |
| `cost`          | yes      | `cheap` (< 50 ms), `medium` (< 1 s), `heavy` (seconds; research mode).                                                                   |
| `contexts`      | yes      | `window`, `worker`, `serviceworker`, `iframe` (SDK), `css` (CSS-only probe), `server` (capture).                                         |
| `requires`      | no       | `secureContext`, `userActivation`, `crossOriginIsolated`, `permission` (list).                                                           |
| `repeat`        | no       | Runs used to detect per-call noise.                                                                                                      |
| `timeoutMs`     | no       | Per-run timeout. Required for implemented client-side signals.                                                                           |
| `params`        | no       | Fixed collection parameters; part of the reproducibility contract.                                                                       |
| `raw`           | no       | Raw fields: `name`, `type`, `nullable`, `unit`, `description`.                                                                           |
| `blobs`         | no       | Binary artifacts: `name`, `mediaType`, `perVariant`, `description`.                                                                      |
| `derived`       | no       | Derived values: `name` and a versioned `algo` such as `ja4-v1`.                                                                          |
| `sideEffects`   | no       | Obligations and risks, e.g. `must_close_context`, `may_prompt`, `never_store_key_values`.                                                |
| `defenses`      | no       | Known countermeasures, e.g. `brave-farbling`, `firefox-145-avail-offset`.                                                                |
| `refs`, `notes` | no       | Sources and remarks.                                                                                                                     |

## Tiers

| Tier | Meaning                                                 | Default              |
| ---- | ------------------------------------------------------- | -------------------- |
| T0   | Passive, server-side, no JavaScript                     | on                   |
| T1   | JavaScript without permission prompt or side effects    | on                   |
| T2   | Needs user interaction or observation time              | on after interaction |
| T3   | Needs a permission prompt: explicit per-feature consent | off                  |
| T4   | Research only: costly, intrusive or experimental        | off (research mode)  |

## Reproducibility classes

| `repro`       | A stored observation is reproduced by                                  | Typical signals                                            |
| ------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| `emulator`    | Regenerating it bit-for-bit in a pinned environment from `repro/envs/` | navigator, Intl, CSS, fonts, text metrics, HTTP/2 settings |
| `raw`         | The stored raw record only (hardware-dependent or randomized)          | TLS ClientHello bytes, GPU and audio outputs, sensors      |
| `statistical` | Distributions, not exact values                                        | timing, RTT, behavioural streams                           |

Whatever the class, the raw record is always stored ([ADR 0002](../adr/0002-raw-evidence-first.md)).

## Validation rules

`pnpm registry:validate` fails when:

- the document does not match the schema;
- an `id` or `catalogRef` is duplicated, a catalog item is missing, or an entry is outside the catalog;
- `category` does not match the catalog prefix;
- a T3 entry declares no `requires.permission`, or a permission-gated or `may_prompt` entry is not T3/T4;
- a T0 network entry lacks the `server` context, or an audio entry runs outside `window`;
- a live `AudioContext` entry (`audio.live.*`) lacks `must_close_context`;
- an implemented client-side entry has no `timeoutMs`;
- the schema examples or `repro/envs/*.yaml` do not validate, or reference unknown signal ids.

## Versioning

`registryVersion` follows semantic versioning: minor for added signals or fields, major when an
existing signal's raw shape changes incompatibly. Each entry's `version` is recorded with every raw
record, so old evidence stays interpretable.
