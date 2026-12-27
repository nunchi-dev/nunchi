# nunchi-analysis public API

This page fixes the interfaces other tracks build on: normalization for the service adapters (W9)
and recomputation for the reproducibility tools (W6). Everything not listed here is internal and
may change without notice.

## Versioning rules

1. **Algorithm ids.** Every derivation is a pure function with an id `<name>-v<N>` (regex
   `^[a-z0-9]+([.-][a-z0-9]+)*-v[1-9][0-9]*$`), for example `norm-env.screen-v1`,
   `signal-hash-v1`, `browser-fp-v1`. Same input, same output, on every host and Python version.
2. **Frozen once on `main`.** After an id merges to `main`, its output for a given input never
   changes. A behaviour change ships as `<name>-v<N+1>`; the old implementation stays registered so
   stored bundles still recompute bit for bit. Bug fixes are behaviour changes. A record of a
   signal for which `main` has no collector and no capture module is not an input yet. How an id
   reads such a record may change in place, as long as its output for every bundle without one
   stays byte-identical. The service adapters freeze with `derive-v2`, the first suite to pin
   them: until it is on `main`, no sealed document can depend on one.
3. **Suites.** A suite (`derive-v<N>`) pins one id per slot: the normalizer of every signal, the
   signal hash, the identifier layers, the registry-declared derivations, the rule set, the rules
   that merge a session's records and the service adapters. Adding or changing a slot creates a
   new suite, so a new adapter needs one too; `LATEST_SUITE` names the newest. Suites are frozen
   like ids.
4. **Records carry their versions.** Derived documents record `suite` and an `algorithms` map
   (slot → id); `evidenceMerge` appears from `evidence-merge-v2` on, since `derive-v1` was frozen
   without it. Normalizers declare which registry versions (`SignalResult.v`) of a raw shape they
   understand; other versions fall back to `norm-generic-v1`.
5. **Python API.** Module paths, names and signatures below follow Semantic Versioning of the
   `nunchi-analysis` package (before 1.0 a breaking change bumps the minor version and is announced
   to the dependent tracks first).

## Canonical JSON and digests — `nunchi_analysis.canonical`

| Name                                    | Meaning                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `canonical_json(value) -> str`          | RFC 8785 (the `envDigest` and bundle-file form): UTF-16 key order, no whitespace, ECMAScript numbers. |
| `canonical_bytes(value) -> bytes`       | UTF-8 of the above.                                                                                   |
| `format_number(x) -> str`               | ECMAScript `Number#toString` for finite numbers (`1`, `0.1`, `1e-7`, `1e+21`).                        |
| `digest(domain, value, *, size=16)`     | Lowercase hex of the first `size` bytes of `SHA-256(domain ‖ 0x00 ‖ canonical_bytes(value))`.         |
| `canonical_fits(value, limit) -> bool`  | Whether `canonical_bytes(value)` holds at most `limit` bytes, counted with an early stop.             |
| `sha256_hex(data) -> str`               | Plain SHA-256.                                                                                        |

Non-finite numbers, integers a double cannot hold exactly (beyond 2**53) and non-JSON values
raise. The output is byte-identical to the reproducibility tools' RFC 8785 implementation
(`nunchi_repro.canonical`). Adapters that need a digest of their components use `digest` with
their own algorithm id as `domain`.

## Evidence — `nunchi_analysis.evidence`

```python
@dataclass(frozen=True)
class Evidence:
    session_id: str
    signals: tuple[SignalResult, ...]      # every accepted record, arrival order
    network: Mapping[str, Any]             # network adapter outputs from the capture server
    manifest: BundleManifest | None
    skips: tuple[Skip, ...]                # every `skipped` entry of every segment, in order
    envelopes: tuple[Mapping, ...]        # payload envelopes' scalar fields, `sdk` and `page`,
                                          # segment order
    set_aside: tuple[SignalResult, ...]    # records rule 3 refuses (kept for audit only)
    unknown: tuple[Mapping, ...]           # records of ids the registry does not know (rule 4);
                                          # load_bundle keeps each as its line (StoredRecord)
    dropped: Mapping[str, int]             # probe observations the session's budgets refused,
                                           # by kind (`network/dropped.json`)
    record_nonces: Mapping[tuple[str, str], str]   # (signal id, ctx) -> page nonce of the payload
                                           # with its latest record; empty when not known
    css_hits: Mapping[str, frozenset]      # page nonce -> (catalog, version, bit) of the CSS
                                           # probe URLs it requested (`network/css-probes.jsonl`)

    def signal_ids(self) -> tuple[str, ...]
    def records(self, signal_id) -> Mapping[str, SignalResult]   # ctx -> latest record
    def primary(self, signal_id) -> SignalResult | None          # server for server signals, else
                                                                  # window, worker, … first
    def raw(self, signal_id, ctx=None) -> Any                     # raw of a successful record
    def skip_reason(self, signal_id) -> str | None               # why a signal is absent
    def absent(self) -> Mapping[str, str]                         # every explained absence

@dataclass(frozen=True)
class Skip: signal_id: str; reason: str; payload_id: str | None; ctx: str = "window"

def load_bundle(path, *, memory_budget=None) -> Evidence   # BundleTooLargeError past the budget
class MemoryBudget: limit: int | None; held: int   # one budget for several reads (below)
def evidence_from_payloads(payloads, *, session_id=None, server_signals=(), network=None,
                           manifest=None) -> Evidence
def merge_skip_reasons(skips, recorded=()) -> dict[str, str]   # rule 2 below, for other tools
def skips_from_envelope(envelope) -> list[Skip]
def read_bundle_file(root, path) -> bytes | None   # regular file inside root, size-capped
def parse_cost(data) -> int   # upper estimate of the memory read_json(data) takes, in bytes
def merged(evidence, algo) -> Evidence   # the session by the merge rules `algo`
EVIDENCE_MERGE = "evidence-merge-v1"     # what Evidence itself follows; pinned by derive-v1
EVIDENCE_MERGE_V2 = "evidence-merge-v2"  # pinned by derive-v2 and rules-v1
MAX_JSON_DEPTH = 64                      # nesting levels a bundle file or payload may hold
MAX_BUNDLE_FILE_BYTES = 64 * 2**20       # one bundle file
```

**Merging segments (`evidence-merge-v1`).** A bundle grows one segment per accepted payload, in
the order ingest accepted them (manifest `segments`). The reproducibility tools and the adapters
use these rules through this module:

1. **Records** come only from `client/signals.jsonl` (the envelopes repeat them; they are not read
   twice). For each `(signal id, ctx)` the last record wins, so a later collection supersedes an
   earlier one. A `worker` record whose raw `globalScope` names a `SharedWorkerGlobalScope` is
   filed under context `sharedworker` (`record_context(record)`): the SDK runs the context snapshot
   in a dedicated and a shared worker and labels both `worker`.
2. **Absence reasons**: a signal with at least one record (a failed one included: its `err` says
   what happened) has no absence reason, whatever any `skipped` list says; a later skip never
   hides a record. For a signal without records, the latest segment's reason wins, except that
   `plan` (left out by the collection plan) only counts when no segment gave another reason: it
   says the signal was not attempted, not why it is missing. Only a skip in the window counts (an
   entry without `ctx`, or with `window`): what a worker lacks tells nothing of the page.
3. **Server captures**: a client cannot stand in for what the server observed. A signal whose
   registry `contexts` include `server` takes its `server` record first. A record of such a signal
   in a context the registry does not list for it (a client-sent `net.tcp.syn`), and a record from
   the client files or a payload that claims the `server` context, go to `set_aside` and are used
   by nothing.
4. **Unregistered ids** never make a bundle unreadable (ingest accepts any pattern-valid id, and an
   SDK can be newer than this package). Their records go to `unknown`, as stored; their `skipped`
   entries stay in `skips` but give no absence reason. A `skipped` entry without a string id and
   a non-empty string reason is ignored (the empty id is kept, as unregistered), and so is one
   whose `ctx` is not a string.

`evidence-merge-v2` adds one rule. `recompute`, `normalize_evidence` and the rules apply it where
their suite or rule set pins it; the adapters stay on `evidence-merge-v1`, where such a record is a
gap of every field they read.

5. **Fields kept as a digest**: a server record whose raw value is `{connId, $digest, bytes}`, the
   form the capture server gives a connection's fields that are too large for a record, tells
   nothing about its signal. It goes to `set_aside`, so the signal has no hash.

- `load_bundle` needs `manifest.json` or `client/signals.jsonl`. A bundle the server sealed before
  the first payload, or a replay whose payloads carry no records, has no `client/signals.jsonl`,
  does not list it in the manifest's `files` and loads with no client records. A file analysis
  reads (`client/signals.jsonl`, `network/signals.jsonl`, `network/dropped.json`,
  `network/css-probes.jsonl`, `derived/network.json`) that the
  manifest lists but that is missing is a `BundleFormatError`.
- Every bundle file is read through `read_bundle_file`: a regular file inside the bundle
  directory once symlinks are resolved, at most `MAX_BUNDLE_FILE_BYTES` (64 MiB, the limit on
  every bundle file in
  [evidence-bundle.md](../../docs/specs/evidence-bundle.md#limits-on-bundle-files)), read in
  chunks of 1 MiB. A FIFO, a device, a link that leaves the bundle or a larger file is a
  `BundleFormatError`, and `verify` reports such a derived file as a mismatch (`stored`
  `"<unreadable>"`). Analysis sets no tighter limit of its own, on elements, string length or
  the files of a bundle together: readers accept every file within 64 levels and 64 MiB. Ingest
  counts a payload at the larger of its decompressed and its stored (canonical) size, and the
  payloads of a session hold at most 16 MiB at that size
  ([collect-payload.md](../../docs/specs/collect-payload.md#limits)), so the client files ingest
  writes stay far below the limit. Parsed JSON made of tiny values takes 20 to 40 times the
  memory of its text, so a hand-crafted bundle can take much more memory than one ingest writes
  ([#61](https://github.com/nunchi-dev/nunchi/issues/61)). `load_bundle` holds what it parses
  only where analysis uses it: of an envelope, its scalar fields and the string members of `sdk`
  and `page` (its `skipped` entries become `skips`); of a record of an unregistered id, its line
  (`StoredRecord`, parsed again when read). It parses an envelope one member, and one record, at a
  time, so an envelope is never held parsed whole: what it takes is its text and its largest
  member or record. It reads the files of one record per line a line at a time, parses
  `derived/network.json` and the manifest whole (up to about 2.5 GiB for 64 MiB of tiny values),
  and holds the parsed records, `derived/network.json` values and manifest. For a bundle that did
  not come from your own capture server, pass `memory_budget` (bytes): each file's size is checked
  before it is read, and each parse before it starts (`parse_cost` of the file, or of the line,
  checked before the line is copied; an envelope is estimated as if it were parsed whole; the
  check itself copies 1 MiB at a time), against what the files before it left held. The estimate
  is an upper bound: for the bundles in the tests the least budget that loads one is 1.0 to 2.7
  times what reading it allocates (about 1.0 when strings make up the bundle, more for tiny
  values), and up to about 8 times for text of empty objects or one-character strings. It counts
  what Python allocates to read the bundle; the interpreter itself and the allocator's unused
  memory come on top. A bundle that would take more than the budget raises `BundleTooLargeError`
  (a `BundleFormatError`) before the step that would go past it. The default, `None`, checks
  nothing. `recompute`, `verify`, `RawEvidence.from_bundle` and `load_blobs` take the same
  `memory_budget`. They count what they read with it: `recompute` the bundle and each blob an
  adapter or a derivation such as `sha256-v1` reads (twice its size, one at a time); `verify` also
  the recorded suite, the recomputed documents and, for each stored file that differs, parsing it
  and the recomputed one again, and the stored values each mismatch keeps (comparing writes no
  long value out again); `from_bundle` also `derived/network.json`, read whole a second time. A
  `MemoryBudget` given to several of them counts what they hold together, and keeps counting what
  a call held after its result is dropped: give one only to calls whose results are alive at once,
  and make a new one for each bundle. The budget bounds reading the files, not the derivations
  that follow. It reads
  `manifest.json` and `client/signals.jsonl` when present and,
  `client/payloads/<payloadId>.json` (envelopes, in manifest segment order, else by `startedAt`;
  an envelope without a manifest segment or whose `payloadId` differs from its file name is an
  error), `network/signals.jsonl` (server-side records), `network/dropped.json`
  (`Evidence.dropped`), `network/css-probes.jsonl` (`Evidence.css_hits`) and
  `derived/network.json` (adapter
  outputs such as `ja4`, `akamaiH2`, `p0f`). Bundle directories only; extract `.tar.zst`
  archives first.
- `evidence_from_payloads` takes envelopes and `skipped` entries from payloads given as JSON
  objects; `CollectPayload` objects contribute their records only.
- Of `derive-v1` and `derive-v2`, only the adapters read `skips` or `envelopes` (why an input is
  absent, the page); another derivation that uses them ships as a new version.
- JSON is parsed strictly (I-JSON): `NaN`, `Infinity`, numbers beyond the range of a double,
  unpaired surrogates, a member name an object repeats and nesting deeper than `MAX_JSON_DEPTH`
  (64 levels, `[]` is one) are rejected. `load_bundle` raises `BundleFormatError`, `evidence_from_payloads` `ContractError`.
  Ingest refuses a payload deeper than 56 levels
  ([collect-payload.md](../../docs/specs/collect-payload.md#limits)).

## Normalization — `nunchi_analysis.normalize` (used by W9)

```python
@dataclass(frozen=True)
class NormalizedSignal:
    signal_id: str
    ctx: str
    v: int                     # registry version of the raw record
    algo: str                  # normalizer id, e.g. "norm-env.screen-v1"
    fields: Mapping[str, Any]  # every normalized field (JSON values)
    aux: frozenset[str]        # fields kept for rules/matching/adapters, excluded from hashes
    hashed: dict               # property: fields minus aux
    def get(self, name, default=None)

def normalize_raw(signal_id, raw, *, v=1, ctx="window", algo=None) -> NormalizedSignal
def normalize_result(result: SignalResult, *, algo=None) -> NormalizedSignal | None  # None if !ok
def normalize_evidence(evidence, *, suite=None) -> NormalizedEvidence

class NormalizedEvidence:      # signal id -> ctx -> NormalizedSignal
    suite: str
    def records(self, signal_id) -> Mapping[str, NormalizedSignal]
    def primary(self, signal_id) -> NormalizedSignal | None

def get_normalizer(algo) -> Normalizer     # .algo, .version, .raw_versions, .aux, .hashed
def normalizer_algos() -> tuple[str, ...]
GENERIC_NORMALIZER = "norm-generic-v1"
```

- `algo=None` picks the newest normalizer registered for the signal; `normalize_evidence` uses the
  suite's choice. Adapters that must stay reproducible should pin an id (or a suite).
- Normalization never drops information an adapter might need: raw fields are kept (canonical
  JSON values); set-like lists are sorted with the original order kept in an `aux` field such as
  `pluginsOrder`; volatile values (window size, battery, outputs of noisy floats) stay in `aux`.
- A normalizer with `hashed` set hashes only those fields and treats every other field as aux.
  The server-record normalizers use it, so connection bookkeeping (`connId`, `connections`),
  per-connection values and members a capture adds later never reach a hash
  ([derivations.md](derivations.md), "Server records").
- Shared helpers, versioned with the ids that use them: `parse_user_agent(ua, algo=UA_PARSE)
  -> UserAgent` (`ua-parse-v1`: browser, browser_version, browser_major, engine, os, os_version,
  mobile, headless, chromium; it reads the first `UA_PARSE_CHARS` = 8192 characters),
  `gpu_vendor(*texts, algo=GPU_VENDOR)` (`gpu-vendor-v1`), `gpu_backend(renderer)`,
  `is_grease(code)`, `normalize_grease(codes)`, `sorted_strings(values)`, `utf16_key(text)`,
  `round_decimal(x, places)`, `snap_refresh_rate(hz)`, `split_version(version)`,
  `initial_ttl(ttl)` (the observed TTL rounded up to 32, 64, 128 or 255),
  `webgl_identity(raw) -> WebglIdentity` (vendor, renderer and their paths in
  `render.webgl-params`), `font_probe(raw) -> FontProbe` (families probed and installed,
  `fonts-detected-v1`) and `detected_fonts(raw)`. `UA_PARSE_V2` and `GPU_VENDOR_V2` read ASCII
  digits, letters and spaces only, for `device-fp-v2` and the rules: under version 1 a text with
  others, which no browser sends, parses by the Unicode version of the Python that runs it.
- The normalizers of suite `derive-v1` and the identifier layers are described in
  [derivations.md](derivations.md); `nunchi_analysis.layers` exposes `signal_hash`,
  `browser_fingerprint`, `device_fingerprint`, `network_fingerprint`,
  `p0f_stack_signature` (the p0f component without the route) and `LayerValue`.

## Recompute — `nunchi_analysis.recompute` (used by W6)

```python
def recompute(source: Evidence | str | PathLike, *, suite: str | None = None,
              blobs: Mapping[str, bytes] | None = None,
              memory_budget: int | MemoryBudget | None = None) -> Derived

@dataclass(frozen=True)
class Derived:
    suite: str
    documents: Mapping[str, Mapping]   # by path: "derived/fingerprints.json", …
    fingerprints: Mapping              # property
    anomalies: Mapping | None          # property; None when the suite runs no rules
    adapters: Mapping | None           # property; None when the suite pins no adapters
    def files(self) -> dict[str, bytes]        # canonical JSON + "\n", byte-exact
    def algorithms(self) -> dict[str, str]     # for the manifest's `algorithms` map

def verify(path, *, suite=None, memory_budget=None) -> list[Mismatch]   # recompute and compare
def diff_documents(stored, recomputed, *, file=...) -> list[Mismatch]
@dataclass(frozen=True)
class Mismatch: file: str; pointer: str; stored: Any; recomputed: Any   # RFC 6901 pointer
MAX_INLINE_BYTES = 4096   # largest raw value a derived document copies in full
def embedded(value, *, level: int = 0) -> Any   # value or {"$digest", "bytes"}

from nunchi_analysis.versioning import SUITES, LATEST_SUITE, get_suite, Suite, AlgorithmId
```

- A recompute CLI (`nunchi recompute --bundle <path> --algo <suite>`) wraps `recompute` and
  `verify`; `--algo` is a suite name such as `derive-v1`.
- The adapters also read blobs. A bundle directory has its own (`client/blobs/`): when the
  suite pins adapters, each blob an adapter asks for is read and checked against its digest. One
  that does not match, or that the manifest lists and the directory lacks, is a
  `BundleFormatError`. An `Evidence` holds none, so pass them by SHA-256 as `blobs`; one that is
  not given is a gap in `derived/adapters.json` (`blob-missing`).
- `verify` uses the suite recorded in the stored `derived/fingerprints.json`, else the manifest's
  `algorithms.suite`, else the latest, unless one is given; a stored file that is not JSON is a
  mismatch (`stored` `"<not JSON>"`), never an exception.
- A derived document embeds a value from a record (a raw value, a member of one, or a copy
  built from one) in full only when its canonical form holds at most `MAX_INLINE_BYTES`
  (4 KiB). Otherwise it writes the digest form `{"$digest": …, "bytes": n}`: `n` is the size of
  the canonical form and `$digest` the lowercase hex of its SHA-256
  ([evidence-bundle.md](../../docs/specs/evidence-bundle.md#limits-on-bundle-files)). So it does
  for a value that would nest the document deeper than `MAX_JSON_DEPTH`, which only a record
  deeper than the collect limits allow can hold, and for a value that holds an object with a
  `$digest` member at any depth, whatever its size: the contract reserves that name for the
  digest form (`DIGEST_MEMBER`), so a client cannot make up one. The full value stays in the
  bundle's records, so the derived documents grow with the number of signals and rules, not
  with what a client sends.

### Suites

| Suite       | Contents                                                                 |
| ----------- | ------------------------------------------------------------------------ |
| `derive-v1` | normalizers, L1 hashes, registry derivations, L2–L4 layers ([derivations.md](derivations.md)) |
| `derive-v2` | `derive-v1` with `device-fp-v2`, `norm-env.uach-v2` and `norm-audio.speech-voices-v2`, plus rule set `rules-v1` → `derived/anomalies.json` ([rules.md](rules.md)) and the service adapters → `derived/adapters.json` ([adapters](../../docs/adapters/README.md)) |
| `derive-v3` | `derive-v2` with the lists of `env.api-surface` and `render.webgpu` as sets, and normalizers that hash only what the browser or the device decides of `engine.timers`, `media.sdp`, `env.storage`, `hw.device-list`, `hw.generic-sensors` and `hw.motion-sensors` ([derivations.md](derivations.md#suite-derive-v3), issue #84) |
| `derive-v4` | `derive-v3` with `norm-css.nojs-probes-v2`, which hashes a set of CSS probes that the page cut off as its catalog, version and `cutOff` ([derivations.md](derivations.md#suite-derive-v4), issue #83) |
| `derive-v5` | `derive-v4` with `norm-css.nojs-probes-v3`, which hashes a CSS measurement that loaded two intervals as the one whose last load came last ([derivations.md](derivations.md#suite-derive-v5), issue #50) |
| `derive-v6` | `derive-v5` with the blob hashes `sha256-v1` (`pcmSha256`, `variantHashes`), rule set `rules-v2` (R26–R50, I04–I07, `reference-v2`) and `verdicts-v2` ([derivations.md](derivations.md#suite-derive-v6), [rules.md](rules.md#rule-set-rules-v2)) |
| `derive-v7` | `derive-v6` with `norm-render.canvas2d-v2` and `norm-render.webgl-image-v1`, which hash each PNG of `render.canvas2d` 3 and `render.webgl-image` 2 by its core, so Firefox's per-session `deBG` chunk no longer changes the canvas hashes ([derivations.md](derivations.md#suite-derive-v7)); latest |

### `derived/fingerprints.json` (`derivedVersion` 1)

```json
{
  "algorithms": { "canonical": "canonical-json-v1", "signalHash": "signal-hash-v1",
                  "norm:env.screen": "norm-env.screen-v1", "browserFP": "browser-fp-v1" },
  "derivedVersion": 1,
  "derived": { "env.screen": { "taskbarInsets": { "algo": "screen-insets-v1", "value": {} } } },
  "layers": { "browserFP": { "algo": "browser-fp-v1", "value": "<32 hex>",
                             "complete": false, "missing": ["render.webgpu"] } },
  "sessionId": "s_…",
  "signals": { "env.screen": { "window": { "ok": true, "v": 1, "norm": "norm-env.screen-v1",
                                           "hash": "<32 hex>" } },
               "render.webgpu": { "window": { "ok": false, "v": 1, "err": "TimeoutError",
                                              "timedOut": true } } },
  "suite": "derive-v1"
}
```

- `signals.<id>.<ctx>.hash` is the **L1 signal hash** (`signal-hash-v1`):
  `digest("signal-hash-v1", {"fields": hashed, "id": id, "norm": normalizer, "v": v})`.
- `layers` holds L2 `browserFP`, L3 `deviceFP` and L4 `networkFP` (see `docs/derivations.md`).
- `signals.<id>.<ctx>.err` and every value of `layers.<layer>.components` are embedded as
  above. A layer's `value` is still the digest of its full components.
- Keys appear in canonical order; the file is `canonical_bytes(document) + b"\n"`.

## Rules — `nunchi_analysis.rules`

```python
def evaluate(evidence, *, rule_set="rules-v1", reference=None) -> tuple[RuleResult, ...]
class RuleResult:   # .rule (id = stable ruleId, ref = R01..R25, I01..I03, algo, title,
                    # targets, severity),
    ...             # .status, .finding, .params, .evidence (Citation(signal, ctx, path, value))
def explain(result) -> str
RULE_SETS, REFERENCE_V1, Reference
PARAM_TEXT_MAX = 256, PARAM_ITEMS_MAX = 64   # in .rules.engine: params cut to these
```
