# Signal registry specification

`registry/signals.yaml` declares every signal Nunchi collects. It is validated against
`registry/signals.schema.json` and by `scripts/validate-registry.mjs`. Code constants for
TypeScript, Go and Python are generated from it by `scripts/codegen.mjs`.

## Entry fields

| Field           | Required | Meaning                                                                                                                                                        |
| --------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`            | yes      | Stable dotted identifier, e.g. `audio.offline.compressor`. Never reused.                                                                                       |
| `catalogRef`    | yes      | Catalog item in the plan (section 4), e.g. `A1`. Exactly one entry per item.                                                                                   |
| `title`         | yes      | Human-readable name.                                                                                                                                           |
| `version`       | yes      | Bump whenever the collection logic or the raw shape changes.                                                                                                   |
| `status`        | yes      | `planned`, `implemented`, `research` (T4 experiments) or `excluded` (documented only).                                                                         |
| `tier`          | yes      | Consent tier, see below.                                                                                                                                       |
| `category`      | yes      | Must match the catalog prefix (N network, B env, C css, R render, A audio, M media, J engine, H hardware, S storage, E ext, K behavior).                       |
| `stability`     | yes      | `S` hardware/OS level, `M` changes with browser version or settings, `V` volatile.                                                                             |
| `repro`         | yes      | Reproducibility class, see below.                                                                                                                              |
| `goldenFixture` | no       | `true` for `raw` signals that a pinned lab environment still regenerates bit-for-bit (software GPU, fixed CPU class). Implied for `emulator`.                  |
| `refresh`       | no       | When a returning browser collects the signal again: `everySession: true`, or `ttlDays` with optional `onEnvChange`. Defaults by stability ([dedup](dedup.md)). |
| `cost`          | yes      | `cheap` (< 50 ms), `medium` (< 1 s), `heavy` (seconds; research mode).                                                                                         |
| `contexts`      | yes      | `window`, `worker`, `sharedworker`, `serviceworker`, `iframe` (SDK), `css` (CSS-only probe), `server` (capture).                                               |
| `requires`      | no       | `secureContext`, `userActivation`, `crossOriginIsolated`, `permission` (list), `consentCall` (runs only from `collectAfterConsent`, the consent click).        |
| `repeat`        | no       | Runs used to detect per-call noise.                                                                                                                            |
| `timeoutMs`     | no       | Per-run timeout. Required for implemented client-side signals.                                                                                                 |
| `params`        | no       | Fixed collection parameters; part of the reproducibility contract.                                                                                             |
| `raw`           | no       | Raw fields: `name`, `type`, `nullable`, `unit`, `description`.                                                                                                 |
| `blobs`         | no       | Binary artifacts: `name`, `mediaType`, `perVariant`, `description`.                                                                                            |
| `derived`       | no       | Derived values: `name` and a versioned `algo` such as `ja4-v1`.                                                                                                |
| `sideEffects`   | no       | Obligations and risks, listed under [Side effects](#side-effects).                                                                                             |
| `defenses`      | no       | Known countermeasures, e.g. `brave-farbling`, `firefox-145-avail-offset`.                                                                                      |
| `refs`, `notes` | no       | Sources and remarks.                                                                                                                                           |

## Tiers

| Tier | Meaning                                                   | Default              |
| ---- | --------------------------------------------------------- | -------------------- |
| T0   | Passive, server-side, no JavaScript                       | on                   |
| T1   | JavaScript without permission prompt or side effects      | on                   |
| T2   | Needs user interaction or observation time                | on after interaction |
| T3   | Explicit per-feature consent, usually a permission prompt | off                  |
| T4   | Research only: costly, intrusive or experimental          | off (research mode)  |

## Side effects

| `sideEffects` value      | Meaning                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `must_close_context`     | Opens an `AudioContext` or a similar resource that the collector must close           |
| `must_release_gpu`       | Creates a WebGL or WebGPU context that the collector must release                     |
| `must_terminate_worker`  | Starts a worker that the collector must terminate                                     |
| `never_store_key_values` | Observes input; key values are never recorded                                         |
| `may_prompt`             | Can show a permission prompt (T3 or T4 only)                                          |
| `network_probe`          | Sends a request to a probe endpoint                                                   |
| `writes_storage`         | Writes to page storage (an audit id, a test cookie); the entry says what stays behind |
| `starts_sensor`          | Starts device sensors (Generic Sensor API, device motion) for a bounded time          |
| `plays_sound`            | Plays a sound the visitor hears (T4 only, behind its own grant)                       |

## Reproducibility classes

| `repro`       | A stored observation is reproduced by                                  | Typical signals                                            |
| ------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| `emulator`    | Regenerating it bit-for-bit in a pinned environment from `repro/envs/` | navigator, Intl, CSS, fonts, text metrics, HTTP/2 settings |
| `raw`         | The stored raw record only (hardware-dependent or randomized)          | TLS ClientHello bytes, GPU and audio outputs, sensors      |
| `statistical` | Distributions, not exact values                                        | timing, RTT, behavioural streams                           |

Whatever the class, the raw record is always stored ([ADR 0002](../adr/0002-raw-evidence-first.md)).

The class describes a visitor's observation. Some `raw` signals, such as canvas and WebGL output
or the OfflineAudioContext buffer, are hardware-dependent for visitors but deterministic in the
pinned lab environment (software GPU, fixed CPU class). They set `goldenFixture: true`, so CI keeps
golden fixtures for them just as for every `emulator` signal.

## Validation rules

`pnpm registry:validate` fails when:

- the document does not match the schema;
- an `id` or `catalogRef` is duplicated, a catalog item is missing, or an entry is outside the catalog;
- `category` does not match the catalog prefix;
- a T3 entry declares no `requires.permission`, or a permission-gated or `may_prompt` entry is not T3/T4;
- a `plays_sound` entry is not T4 behind `requires.permission`, or `requires.consentCall` comes
  without `requires.permission`;
- a T0 network entry lacks the `server` context, or an audio entry runs outside `window`;
- a live `AudioContext` entry (`audio.live.*`) lacks `must_close_context`;
- an implemented client-side entry has no `timeoutMs`;
- `goldenFixture` is set on an `emulator` entry (it is implied) or is `true` on a `statistical`
  entry;
- `refresh` does not hold exactly one of `everySession` and `ttlDays`, or sets `onEnvChange`
  together with `everySession`;
- the schema examples or `repro/envs/*.yaml` do not validate, reference unknown signal ids, or
  break the deduplication rules (example `envDigest`, plan modes, segments, `retainUntil`).

## Versioning

`registryVersion` follows semantic versioning: minor for added signals or fields, major when an
existing signal's raw shape changes incompatibly. Each entry's `version` is recorded with every raw
record, so old evidence stays interpretable.
