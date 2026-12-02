# W6 contract proposal: reproducibility tooling

- Track: W6 (reproducibility tools), branch `track/w6-repro`
- Status: proposed, for the main session (contract owner) and tracks W3, W5, W1/W2, W9
- Scope of W6 itself: `repro/**`, `server/internal/replay/**`, `server/cmd/nunchi-replay/**`

W6 built the recompute CLI, the bundle diff, the replay harness, the pinned Chromium image with its
`env.yaml` runner and golden fixtures, and a probe runner for pinned third-party scripts. Doing so
surfaced the contract gaps below. W6 code already follows the proposals where it writes data
(lab bundles, golden fixtures), so adopting them changes no fixture.

| #   | Change                                                       | Files                                     | Affects      |
| --- | ------------------------------------------------------------ | ----------------------------------------- | ------------ |
| 1   | Store every accepted payload envelope in the bundle          | `docs/specs/evidence-bundle.md`           | W3, W5       |
| 2   | Canonical JSON (RFC 8785) for signal lines and derived files | `docs/specs/evidence-bundle.md`           | W3, W5       |
| 3   | One producer per derived file; add `derived/network.json`    | `docs/specs/evidence-bundle.md`           | W3, W5       |
| 4   | Recompute API of the analysis package                        | `analysis/` (W5)                          | W5           |
| 5   | Capture modules: replay hooks besides `net.Listener`         | `server/internal/*cap` (W3)               | W3           |
| 6   | Ingest replay mode                                           | `server/internal/ingest` (W3), dedup spec | W3           |
| 7   | `env-spec`: image digest and hardware                        | `schemas/env-spec.schema.json`, validator | W0, W6, W9   |
| 8   | Biome must not format fixtures                               | `biome.json`                              | main session |
| 9   | CI jobs for `repro/`                                         | `.github/workflows/ci.yml`                | main session |

## 1. Payload envelopes in the bundle

**Change.** Add to the layout in `docs/specs/evidence-bundle.md`:

```diff
   client/signals.jsonl          one SignalResult per line, raw values exactly as received
+  client/payloads/<payloadId>.json
+                                every accepted payload envelope, one per segment, inline blob
+                                `data` removed (the content is in client/blobs/)
   client/blobs/<sha256>.<ext>   binary artifacts referenced by the payload
```

and to "Deduplication": "Ingest stores the envelope of each accepted payload as
`client/payloads/<payloadId>.json` (role `client-raw`, `application/json`, canonical JSON per
item 2)." The manifest schema already allows the path; no schema change.

**Why.** Replaying a multi-segment bundle (`full` + `delta` + `heartbeat`) needs each segment's
envelope. Several envelope fields exist nowhere else in the bundle: `skipped` (the collect spec
requires that the absence of a signal is never ambiguous), `envDigest`, `nonce`, `startedAt`,
`page`. Without the envelopes, `client/signals.jsonl` also cannot be split back into segments, and
the payload-local `blobRefs` (`b0`) cannot be resolved to blob digests.

**Status in W6.** `nunchi run` writes it; `nunchi replay`, `nunchi-replay ingest` and the golden
tooling read it. `repro/fixtures/bundles/lab-chromium-segments` is a three-segment example.

## 2. Canonical JSON for signal lines and derived files

**Change.** In "Lossless formats" and "Recompute, replay, regenerate": every line of
`client/signals.jsonl`, every `client/payloads/*.json` and every JSON file under `derived/` is the
RFC 8785 canonical form of its value (members sorted by UTF-16 code units, no insignificant
whitespace, numbers as ECMAScript `Number#toString`, strings as `JSON.stringify` escapes them),
followed by one `\n` for files. This is the form `docs/specs/dedup.md` already prescribes for
`envDigest` and the SDK's `stableStringify` produces.

**Why.** Recompute compares derived files bit-for-bit, and the producers are written in Go (W3)
and Python (W5). Their default encoders disagree (Go escapes `<`, `>`, `&` and U+2028; Python
writes `1e-07` and `1.0`). Reference implementations with shared test vectors:
`repro/python/src/nunchi_repro/canonical.py` and `server/internal/replay/canonical.go`.

## 3. One producer per derived file

**Change.** Every file under `derived/` has exactly one producer, which also implements its
recompute:

| File                        | Producer                                 | Recompute entry point                |
| --------------------------- | ---------------------------------------- | ------------------------------------ |
| `derived/fingerprints.json` | analysis (W5): hashes, L1–L5             | `nunchi_analysis.recompute` (item 4) |
| `derived/anomalies.json`    | analysis (W5): consistency rules         | `nunchi_analysis.recompute`          |
| `derived/network.json`      | server (W3): JA3, JA4, Akamai, p0f, JA4T | `nunchi-replay recompute` (Go)       |

Each file is a JSON object keyed by the output names of `manifest.algorithms`; every output in a
derived file has an entry there.

**Why.** Plan §5.8 requires the network fingerprints to run the same Go code at capture and at
recompute time. A file shared by two languages could not be rebuilt by either. `nunchi recompute`
runs every available producer and compares each file; unavailable producers are reported, not
silently skipped.

## 4. Recompute API of the analysis package (W5)

`nunchi recompute` (repro/python) expects:

```python
# nunchi_analysis/recompute.py
OWNED: tuple[str, ...] = ("derived/fingerprints.json", "derived/anomalies.json")  # globs allowed

def recompute(bundle_dir: pathlib.Path, algorithms: Mapping[str, str]) -> Mapping[str, bytes]:
    """Rebuild the derived files this package owns, keyed by bundle path, in canonical bytes."""
```

`algorithms` is `manifest.algorithms` with any `--algo name=version` overrides. If W5 settles on a
different shape, only the adapter `AnalysisProducer` in `repro/python/src/nunchi_repro/recompute.py`
changes. Until the module exists the producer reports itself unavailable.

## 5. Capture modules and the replay harness (W3)

The harness (`server/internal/replay`) hands captured connections to capture modules through a
virtual `net.Listener` whose `net.Conn`s replay each TCP segment as one read and report the
captured 4-tuple (`RemoteAddr` is the captured client, so SYN correlation works). W3's
listener-based design fits as is. Additionally:

1. Expose pure parsers for the stored extracts, so that bundles without packet captures replay
   too: for example `tlscap.ParseClientHello(msg []byte)`, `h2cap.ParsePreface(b []byte)`,
   `h1cap.ParseRequest(b []byte)`, each returning the derived values.
2. Report captures through an injected sink (per listener or per server), not global state, so
   that a replay can collect what it fed in.
3. Adapters live in `server/internal/replay` and call `replay.Register` from `init`; the capture
   packages never import `replay`.

## 6. Ingest replay mode (W3)

`nunchi-replay ingest` re-sends stored envelopes in segment order with their `payloadId` and
`attempt`, marked with `X-Nunchi-Replay: 1` and `X-Nunchi-Received-At: <segment receivedAt>`. For
the rebuilt bundle to equal the original, ingest needs a replay mode, enabled by a flag or test
build and only on loopback listeners:

- accept the stored `sid` and `nonce` (no server-issued nonce exists for a replayed session);
- take `receivedAt` (and `createdAt`) from `X-Nunchi-Received-At` instead of the clock;
- answer repeated `(sid, payloadId)` with `200 {"status": "duplicate"}` (already specified).

`nunchi replay` (Python) is the reference: re-ingesting the lab fixture rebuilds it byte for byte.

## 7. Environment spec: image and hardware

Proposed additions to `schemas/env-spec.schema.json` (both optional):

```json
"image": {
  "type": "object",
  "required": ["ref"],
  "additionalProperties": false,
  "properties": {
    "ref": { "type": "string", "description": "Container image reference (tag)." },
    "digest": { "type": "string", "pattern": "^sha256:[a-f0-9]{64}$" }
  }
},
"hardware": {
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "cpus": { "type": "integer", "minimum": 1, "description": "CPUs visible to the browser." },
    "memoryGiB": { "type": "number", "exclusiveMinimum": 0, "description": "Host memory (informational)." }
  }
}
```

**Why.** The image is the pin for `browser.version: pinned-by-image`, but only a free-text note
links them, and bundles cannot record which build produced them. `navigator.hardwareConcurrency`
follows the container's CPU affinity: the runner pins 4 CPUs (`repro/images/chromium/image.yaml`,
`--cpuset-cpus 0-3`), so it is 4 on any host with at least 4 CPUs, CI runners included.
`navigator.deviceMemory` follows the host's physical memory and cgroups do not change it, so it
must be recorded rather than pinned. Neither feeds the current golden fixtures (`env.hardware` is
`raw` without `goldenFixture`), but class-A adapter vectors (FingerprintJS) include both.

Two properties of the reference environment are deliberate and documented in
`repro/images/README.md`: the container has no network, so `navigator.onLine` is `false`, and the
browser is automated, so `navigator.webdriver` is `true`.

## 8. Biome and byte-exact fixtures

Add `"!repro/fixtures"` to `files.includes` in the root `biome.json`. Fixture files are hashed
into manifests and golden fixtures are written by `nunchi golden --update`; `pnpm format` must
never rewrite them. Until then `repro/fixtures/biome.jsonc` (a nested configuration) excludes JSON
there.

## 9. CI (proposed, not added by W6)

W6 adds no workflow. Proposed changes to `.github/workflows/ci.yml`:

1. Path filter `repro`: `repro/**`, `analysis/**` (path dependency), `schemas/**`. Add
   `repro/fixtures/**` to the `go` filter (replay tests read the lab bundle).
2. Job `repro` (Python):

   ```yaml
   repro:
     needs: changes
     if: needs.changes.outputs.repro == 'true'
     runs-on: ubuntu-latest
     defaults: { run: { working-directory: repro/python } }
     steps:
       - uses: actions/checkout@v4
       - uses: astral-sh/setup-uv@v6
       - run: uv sync --locked
       - run: uv run ruff format --check .
       - run: uv run ruff check .
       - run: uv run pytest -m "not docker"
   ```

3. Job `golden` (the completion criterion: identical values in three runs):

   ```yaml
   golden:
     needs: changes
     if: needs.changes.outputs.repro == 'true' || needs.changes.outputs.ts == 'true'
     runs-on: ubuntu-latest   # 4 vCPUs: matches the pinned CPU set
     steps:
       - uses: actions/checkout@v4
       - uses: pnpm/action-setup@v4
       - uses: actions/setup-node@v4
         with: { node-version: 24, cache: pnpm }
       - run: pnpm install --frozen-lockfile
       - run: pnpm --filter @nunchi/sdk build
       - uses: astral-sh/setup-uv@v6
       - working-directory: repro/python
         run: |
           uv sync --locked
           uv run nunchi golden --env ../envs/chromium-linux-swiftshader.yaml --runs 3
           uv run pytest -m docker
   ```

   `nunchi golden` builds the image from `repro/images/chromium/` on first use (about five
   minutes; cache it with `docker/build-push-action` and the GitHub Actions cache, or pull a
   published digest, see below). It exits 1 when the three runs disagree or differ from
   `repro/fixtures/golden/`.

4. Add `repro` and `golden` to `ci-ok`'s `needs`.
5. Later: a nightly `golden` run to catch drift, and a workflow that publishes
   `ghcr.io/nunchi-dev/repro-chromium` by digest when `repro/images/**` changes on `main`
   (recorded through item 7).

## Follow-ups inside W6

- Synthetic-cohort simulator (`repro/simulate/`): separate pull request.
- Network scenarios (tc/netem latency, proxy and VPN containers): need the capture server (W3,
  W4) to be measurable; separate pull request.
- `.tar.zst` bundle archives in `nunchi verify/diff/recompute` (directories only today).
- More golden fixtures as the W1/W2 collectors land: the scope (41 signals) comes from the
  generated metadata, so new collectors show up as `NEW` until `nunchi golden --update`.
