# W6 contract proposal: reproducibility tooling

- Track: W6 (reproducibility tools), branch `track/w6-repro`
- Status: accepted by the main session (contract owner); spec changes in nunchi-dev/nunchi#32
- Scope of W6 itself: `repro/**`, `server/internal/replay/**`, `server/cmd/nunchi-replay/**`

W6 built the recompute CLI, the bundle diff, the replay harness, the pinned Chromium image with its
`env.yaml` runner and golden fixtures, and a probe runner for pinned third-party scripts. Doing so
surfaced the contract gaps below. W6 code already follows the proposals where it writes data
(lab bundles, golden fixtures), so adopting them changes no fixture.

Several points overlap with W5's proposal and are settled by nunchi-dev/nunchi#10 (registry
0.3.0): one writer per derived file with `derived/network.json` from the capture server,
canonical JSON for derived documents, `suite` in `manifest.algorithms`, and SHA-256 `blobRefs`.
W6 follows them. The main session accepted items 1, 2, 6, 7, 8 and 9: the spec and schema
changes are in nunchi-dev/nunchi#32 (with shared canonical-JSON test vectors), the Biome and CI
changes in this pull request, and the ingest replay mode is implemented by W3.

| #   | Change                                                    | Files                                     | Affects      | Status                   |
| --- | --------------------------------------------------------- | ----------------------------------------- | ------------ | ------------------------ |
| 1   | Store every accepted payload envelope in the bundle       | `docs/specs/evidence-bundle.md`           | W3, W5       | accepted, #32            |
| 2   | Canonical JSON for signal lines and payload envelopes too | `docs/specs/evidence-bundle.md`           | W3, W5       | accepted, #32 (all JSON) |
| 3   | One writer per derived file, `derived/network.json`       | `docs/specs/evidence-bundle.md`           | W3, W5       | settled in #10           |
| 4   | Recompute API of the analysis package                     | `analysis/` (W5)                          | W5, W6       | settled in #7            |
| 5   | Capture modules: replay hooks besides `net.Listener`      | `server/internal/*cap` (W3)               | W3           | largely met by #11       |
| 6   | Ingest replay mode                                        | `server/internal/ingest` (W3), dedup spec | W3           | accepted, #32; W3 builds |
| 7   | `env-spec`: image digest and hardware                     | `schemas/env-spec.schema.json`, validator | W0, W6, W9   | accepted, #32            |
| 8   | Biome must not format fixtures                            | `biome.json`                              | main session | done in this PR          |
| 9   | CI jobs for `repro/`                                      | `.github/workflows/ci.yml`                | main session | done in this PR          |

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
`page`. Without the envelopes, `client/signals.jsonl` also cannot be split back into segments.
(Resolving blobs from records no longer needs them: #10 made `blobRefs` SHA-256 addresses.)

**Status in W6.** `nunchi run` writes it; `nunchi replay`, `nunchi-replay ingest` and the golden
tooling read it. `repro/fixtures/bundles/lab-chromium-segments` is a three-segment example.

## 2. Canonical JSON for signal lines and payload envelopes

**Change.** #10 makes every `derived/` document canonical JSON plus a line feed. Extend the rule
to every line of `client/signals.jsonl` and `network/signals.jsonl` and to every
`client/payloads/*.json`: the RFC 8785 form (members sorted by UTF-16 code units, no
insignificant whitespace, numbers as ECMAScript `Number#toString`, strings as `JSON.stringify`
escapes them), the form `docs/specs/dedup.md` already prescribes for `envDigest`.

**Why.** "Exactly as received" fixes the values but not the bytes of a record. Replay compares the
rebuilt client files with the stored ones by digest, so the server's writer (Go) and the reference
assembler (Python) must serialise records identically. Their default encoders disagree (Go escapes
`<`, `>`, `&` and U+2028; Python writes `1e-07` and `1.0`). Every implementation is tested against
the shared vectors (`schemas/examples/canonical-json.vectors.json`, nunchi-dev/nunchi#32):
`repro/python/src/nunchi_repro/canonical.py`, `server/internal/canonjson` (Go; the replay harness
uses it since #42 landed) and `analysis/src/nunchi_analysis/canonical.py`.

## 3. One writer per derived file (settled in #10)

`derived/network.json` (capture server: `{"algorithms", "derivedVersion", "values"}`),
`derived/fingerprints.json`, `derived/anomalies.json` and `derived/adapters.json` (analysis).
Recompute runs the network adapters first, then the recorded analysis suite. `nunchi recompute`
does exactly that:
`nunchi-replay recompute` rebuilds `derived/network.json`, and the analysis producer reads the
recomputed file through a working copy of the bundle.

## 4. Recompute API of the analysis package (settled in #7)

`nunchi recompute` calls `nunchi_analysis.recompute.recompute(bundle_dir, suite=...)` and compares
`Derived.files()` byte for byte. The suite is an explicit `--algo derive-v<N>`, else
`algorithms.suite` of the manifest, else the `suite` of the stored `derived/fingerprints.json`.
Checked against W5's branch: on its `derive-v1` golden bundle the recomputed
`derived/fingerprints.json` matches byte for byte.

## 5. Capture modules and the replay harness (W3)

The harness (`server/internal/replay`) hands captured connections to capture modules through a
virtual `net.Listener` whose `net.Conn`s replay each TCP segment as one read and report the
captured 4-tuple (`RemoteAddr` is the captured client, so SYN correlation works). W3's
nunchi-dev/nunchi#11 provides what an adapter needs: `tlscap.ReadClientHello(io.Reader, max)`,
`tlscap.Peek(net.Conn, max)`, `tlscap.ParseClientHello(msg)` for stored extracts and
`netfp.ComputeAll` / `netfp.Algorithms` for the values. Once #11 is on `main`, W6 adds the
adapter (`server/internal/replay`, registered with `replay.Register`) that writes
`derived/network.json` from captures and stored extracts. Still requested from W3:

1. The same pure entry points for HTTP/2 and HTTP/1.1 (`h2cap`, `h1cap`), as #11 announces.
2. Captures reported through the injected `store.Recorder`, never global state, so that a replay
   can collect what it fed in (true in #11 today; please keep it that way).

## 6. Ingest replay mode (W3)

`nunchi-replay ingest` re-sends stored envelopes in segment order with their `payloadId` and
`attempt`, marked with `X-Nunchi-Replay: 1` and `X-Nunchi-Received-At: <segment receivedAt>`. For
the rebuilt bundle to have the original's client part, ingest needs a replay mode, enabled by a
flag or test build and only on loopback listeners:

- accept the stored `sid` and `nonce` (no server-issued nonce exists for a replayed session);
- take `receivedAt` (and `createdAt`) from `X-Nunchi-Received-At` instead of the clock;
- answer repeated `(sid, payloadId)` with `200 {"status": "duplicate"}` (already specified);
- accept `encoding: upload` blobs again on the blob endpoint, after the payload that references
  them, authorised by that payload's `sid` and `nonce`;
- not bind the replaying connection to the session: the loopback client that replays is not the
  visitor, so its request head, addresses and round-trip samples are not evidence.

The guarantee is scoped to the client part (review round 1, nunchi-dev/nunchi#32): every file
under `client/`, byte for byte, and the manifest's `segments`. Network files record the original
connections, which envelopes do not carry, derived files are rebuilt by recompute, and
`createdAt` may precede the first payload; the tools compare none of them and not the Merkle
root. `nunchi replay` (Python) is the reference: re-ingesting the lab fixture, which holds nothing
but its client part, rebuilds it byte for byte.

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
- Network scenarios: done. `network.latencyMs`, `jitterMs` and `lossPercent` are applied with
  tc/netem on the runner's loopback, `mtu` with `ip link`, and `proxy: http` sends the browser
  through a relay proxy in the driver with only the browser-proxy leg shaped; each run checks the
  page's round trip, the server's TCP round trip and segment size, and the proxy's use, and checks
  jitter and loss in the qdisc in force (their effect is recorded, not measured against the spec)
  (`repro/envs/chromium-linux-{proxy,vpn,lossy}.yaml`). Proxy and VPN detection against the
  capture server (W3, W4, rules 7 and 10) still needs the server as the far end in compose.
- `.tar.zst` bundle archives in `nunchi verify/diff/recompute`: done (`.tar` and `.tar.zst`).
- Pinned Firefox and WebKit images and a second runner (`local-playwright`): done.
- More golden fixtures as the W1/W2 collectors land: the scope (41 signals) comes from the
  generated metadata, so new collectors show up as `NEW` until `nunchi golden --update`.
