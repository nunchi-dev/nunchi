# Service fingerprint adapters

Adapters turn the raw evidence Nunchi stores into the values that specific libraries, vendors and
standards compute (plan §5.8). They run on the server over stored evidence, so a corrected
adapter can be re-run on old sessions. Code: [`analysis/src/nunchi_analysis/adapters/`](../../analysis/src/nunchi_analysis/adapters).

## Interface

```python
adapter.id          # "fingerprintjs-v1"
adapter.target      # service, pinned version, license, source
adapter.fidelity    # A, B or C
adapter.requires    # (Requirement(signal, fields, when), ...)
adapter.compute(evidence) -> AdapterResult(value, components, missing, notes)
```

- `id` is an algorithm id `<name>-v<N>`, the rule W5 set for every derivation: frozen once on
  `main`, and any change of output for the same raw input (a bug fix, or retargeting another
  library version) ships as `<name>-v<N+1>` while the old adapter stays. A record of a signal
  for which `main` has no collector and no capture module is not an input yet, so how an adapter
  reads it may change in place ([api.md](../../analysis/docs/api.md), versioning rule 2). The
  reproduced library or vendor version lives in `target.version`.
- `evidence` is a `RawEvidence`: one session's signal records (SDK and server-side), skip
  reasons, blobs by SHA-256 and the capture server's `derived/network.json`. Build it with
  `RawEvidence.from_bundle(dir)` (evidence-bundle layout; skip reasons come from the segment
  envelopes `client/payloads/<payloadId>.json`), `RawEvidence.from_payloads(...)` (collect
  payloads in ingest order), `RawEvidence.from_evidence(evidence, blobs=...)` (W5's in-memory
  `Evidence`, which keeps no blob bytes: pass them, since the fidelity-A adapters read canvas,
  WebGL and audio blobs) or `RawEvidence.from_directory(dir)` (golden vectors). Segments merge
  by W5's rules (`evidence-merge-v1`): the last record per signal and context wins, and the
  context order is window, server, worker, shared worker, service worker, iframe, CSS (a worker
  record from a `SharedWorkerGlobalScope` is filed as shared worker); a signal with a record has
  no skip reason, and otherwise the latest segment's reason wins, where `plan` (not attempted)
  only counts when no segment gave another reason, and a skip outside the window (its `ctx`)
  never does. A signal the server captures takes its `server` record first, and a client record
  claiming `server` (or a server-captured signal in a context the registry does not list) is set
  aside, unread; a record or skip of an id the registry does not know is kept apart and gives no
  gap. Bundle files are strict I-JSON (no object repeats a member name), JSON lines end at `\n`
  only, and a bundle sealed before the first payload loads without records.
  Each JSON or JSON Lines file may nest 64 levels and hold 64 MiB (evidence-bundle.md, limits on
  bundle files): a file past either limit is malformed, and no tighter limit is set. Blobs are
  opaque bytes, read when an adapter asks for one and checked against their digest only; one the
  manifest lists must be in the bundle.
- A client chooses every value, up to 16 MiB of them, and `recompute()` runs the adapters, so
  what they cost is bounded (`test_adapters_cost.py`). A record whose raw value is over 128 KiB as
  canonical JSON (`RAW_MAX`) is `malformed` for every field read from it. A browser's records are
  about a third of that at most, but for the voices: Firefox on Linux lists up to 14,805 of
  speech-dispatcher's in 2.4 MB, so `audio.speech-voices` may hold 4 MiB and 30,000 voices.
- Within the limits no step costs time or memory in the square of a value's length. Where a
  library's own result does, on values no browser sends, the value is `malformed`: a WebGL
  extension listed twice, a WebGL parameter with more than four names, and a codec descriptor
  listed twice or two codec attributes on one line of an offer. So is a blob longer than the
  canvas or the audio buffer a library renders.
- An adapter calculates only with values that are numbers (`plain_number`) or that JavaScript's
  own conversions made numbers; anything else is `malformed`. It writes a value as text only as
  JavaScript does (`js_string`). Should a value exceed Python's recursion or a number's range all
  the same, that adapter alone has no value, and reports `malformed` for every signal it declares.
  Running out of memory ends the analysis instead: it depends on the machine, and no sealed document
  may.
- When a required input is absent, `value` is `None` and `missing` lists every gap as
  `Missing(signal, reason, field, component)`. Reasons: `not-collected`, `skipped:<reason>` (the
  SDK's skip reason, e.g. `skipped:consent`), `failed:<ErrorName>` (also for a variant whose drawing
  threw, which the SDK records as the error and no hash; the field names the variant),
  `field-missing`, `variant-missing`, `blob-missing` (named by the hash; a value that is not 64 hex
  digits names no blob and is `malformed`), `not-issued` for the
  first-party ID cookie, which the server issues only to visitors who opt into the research
  contribution, `raw-version:<v>` for a record whose registry version is not the one the adapters
  read (`RAW_VERSIONS` in `evidence.py`: the W9-contract §2 shapes, for example `env.navigator` 2;
  the SDK's `env.navigator` 1 lists plugin names instead of objects; a component that declares only
  fields that are the same in an earlier version reads that version too, `SAME_IN_EARLIER_VERSIONS`:
  ThumbmarkJS reads A2's `thumbmark` from versions 1 and 2), and `malformed` for a raw value of an
  unexpected shape (a missing nested key, a `null` where an object belongs, a number beyond the
  range of a double, an object with a `$js` member that is no raw tag: a broken or unknown tag, or
  the `error` tag, which only a report uses; an object with a `$digest` member at any depth, a
  name the digest form reserves), named by the field that holds it (the fields one step
  reads together are named together, a record read whole by its signal alone; the adapter fuzz test
  checks every adapter for this). Components whose inputs exist are still computed, and one
  malformed field never fails the other adapters or the report. Each part of a value is also run
  through the reproduced library's own serializer where it is read, so a value that one refuses is a
  gap of that part. Should the hash over the parts fail all the same, that adapter alone has no
  value: it reports `malformed` for every signal it declares, with component `combination`.
- A feature the browser lacks is a value, not a gap. When the SDK reports `skipped:unsupported`,
  the A adapters return the library's own fallback (FingerprintJS `audio: -2`, ThumbmarkJS
  `speech: {supported: false, ...}`), and the B and C models record the measurement or
  fingerprint attribute as `undefined` (`{"$js": "undefined"}` in the report) and keep a value.
  A `render.webgl-params` or `render.webgl-image` record with `contextType: null` (the browser
  has the WebGL interface but created no context) counts the same: FingerprintJS's WebGL sources
  give `-1`, ThumbmarkJS `{webgl: 'unsupported'}` and the videocard `"undefined"`, and every
  WebGL measurement or attribute of the B and C models `undefined`. Without `contextType`, or
  with a value the signal does not know, the record is `malformed` (W9-contract §2, "Browsers
  without a WebGL context").
- `python -m nunchi_analysis.adapters compute <dir>` runs every adapter; `report <dir>` prints
  the visitor report's `adapters[]` section (below); `derived <dir> --suite <name>` prints the
  sealed `derived/adapters.json`. `<dir>` is a bundle or golden vector.

## Adapters

| Id                            | Target                                  | Grade        | License of the target | Notes                                  |
| ----------------------------- | --------------------------------------- | ------------ | --------------------- | -------------------------------------- |
| `fingerprintjs-v1`            | FingerprintJS 5.3.0 `visitorId`         | A            | MIT                   | [details](fingerprintjs.md)            |
| `thumbmarkjs-v1`              | ThumbmarkJS 1.13.0 `thumbmark`          | A            | MIT                   | [details](thumbmarkjs.md)              |
| `clientjs-v1`                 | ClientJS 0.2.1 `getFingerprint()`       | A            | Apache-2.0            | [details](clientjs.md)                 |
| `fingerprint-pro-model-v1`    | Fingerprint Pro measurement set (82)    | B            | —                     | [details](vendor-models.md)            |
| `signifyd-model-v1`           | Signifyd measurement set (82)           | B            | —                     | [details](vendor-models.md)            |
| `akamai-bot-manager-model-v1` | Akamai Bot Manager measurement set (16) | B            | —                     | [details](vendor-models.md)            |
| `human-security-model-v1`     | HUMAN Security attributes (27)          | B            | —                     | [details](vendor-models.md)            |
| `sift-science-model-v1`       | Sift Science attributes (31)            | B            | —                     | [details](vendor-models.md)            |
| `fingerprint-pro-matching-v1` | Fingerprint Pro matching behaviour      | C            | —                     | [details](fingerprint-pro-matching.md) |
| `creepjs-v1` (reserved)       | CreepJS                                 | A (deferred) | MIT                   | [gap analysis](creepjs.md)             |

Network fingerprints (JA4, Akamai HTTP/2, JA3, JA3N, PeetPrint, p0f, and JA4T and JA4H when JA4+
is enabled) are computed by the capture server (track W3), in Go, so that capture and
recomputation share one implementation. They are written to `derived/network.json` under W3's
algorithm ids (`ja4-v1`, `akamai-h2-v1`, ...); the report lists them next to the adapters here.

## Visitor report

`adapters_report(evidence)` builds the `adapters[]` section of the visitor report (W7's
contract proposal) in [`report.py`](../../analysis/src/nunchi_analysis/adapters/report.py): client
libraries, then network fingerprints, then models. Each entry is
`{id, target, fidelity, layer, value, missing, components, notes}`:

- `layer` is `client` (grade A libraries), `network` (from `derived/network.json`) or `model`
  (grades B and C);
- `value`, the identifier an adapter computed (an Akamai fingerprint, for one), is written whole:
  only components and a gap's `field` and `detail` are shortened, as below;
- `missing` items are `{signal, reason, detail, field?, component?}` with `reason` in the report
  vocabulary (`unsupported`, `blocked`, `consent`, `unavailable`, `error`) and `detail` the
  adapter's precise reason, at most 200 characters as the schema allows, and `field` and
  `component` at most 256: longer client text (an error name, a raw version, a WebGL extension
  name) keeps one character less and ends in `…` (U+2026), as evidence-bundle.md cuts strings;
- a network adapter the deployment does not run (JA4T and JA4H while JA4+ is off) has no entry;
  one that runs without producing a value is listed with `value: null`;
- component values above 256 bytes of canonical JSON are replaced by
  `{"$digest": <32 hex>, "bytes": n}` (canvas data URLs, WebGL parameter lists);
- grade D does not exist in the package, so it can never appear.

The analysis pipeline seals the client and model entries as `derived/adapters.json`: W5's
`recompute()` writes it with the adapters its suite pins, from `derive-v2` on
(`adapters_document(evidence, suite=..., adapters=...)`, or `adapters_file` for the exact bytes:
canonical JSON and one line feed), and the capture server inserts the network entries when it builds the report
([W9-contract.md §6](../proposals/W9-contract.md#6-visitor-report-adapters-decision-for-w7)).

## Fidelity grades

| Grade                    | Meaning                                                                                                                                                    | Verification                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| A, exact                 | The published algorithm, reproduced from raw evidence                                                                                                      | Bit-for-bit equality with the real library run in pinned browsers ([golden vectors](../../analysis/tests/adapters/golden/README.md)) |
| B, measurement-set model | `digest(<adapter id>, measurements)` over the measurements research attributes to a vendor; every result carries `upper-bound model, not a real vendor ID` | Every published measurement is mapped or explicitly omitted (tested)                                                                 |
| C, matching-policy model | The observed matching policy of a vendor                                                                                                                   | WWW '26 Table 3 as regression tests                                                                                                  |
| D, excluded              | Real vendor visitor IDs, payload decryption, reverse engineering of obfuscated scripts                                                                     | Not built                                                                                                                            |

FingerprintJS v4 (BSL 1.1) was not opened or consulted: only v5 (MIT) is referenced.

## Reverse index

Every adapter declares the registry signals and raw fields it reads. The signal → adapter index is
generated from those declarations into
[`requires.json`](../../analysis/src/nunchi_analysis/adapters/requires.json)
(`python -m nunchi_analysis.adapters requires --write`); a test fails when it is stale, and
another proves each fidelity-A adapter reads nothing it does not declare. `pnpm codegen` copies
the index into the generated signal constants as `ADAPTERS_BY_SIGNAL` (TypeScript, Python) and
`AdaptersBySignal` (Go), and `pnpm registry:validate` rejects signal ids the registry does not
have ([W9-contract.md §3](../proposals/W9-contract.md#3-reverse-index-registry-usedby)). After
changing an adapter's `requires`, run both:

```sh
cd analysis && uv run python -m nunchi_analysis.adapters requires --write && cd ..
pnpm codegen
```

## Raw shapes

The fields the adapters read are proposed in [W9-contract.md](../proposals/W9-contract.md). Until
the SDK collectors ship them, the golden vectors come from a reference collector that implements
the proposal ([`collect.js`](../../analysis/tests/adapters/golden/collect.js)).

## Scope

Adapters compute values; they never feed values back into a browser or present them to a site
([ADR 0004](../adr/0004-scope-guard.md)). The B and C models describe what public research
observed; they do not predict, decode or impersonate any vendor's identifiers.

## Third-party code

The adapters port algorithms and data from the target libraries. The root
[NOTICE](../../NOTICE) carries the attribution and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)
the upstream license texts. The package ships the same texts in
`nunchi_analysis/adapters/THIRD_PARTY_LICENSES.md`, so every wheel and sdist carries them, and
each ported module names that file in its first lines.
