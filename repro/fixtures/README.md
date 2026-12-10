# Fixtures

Lab and synthetic evidence only: never real-visitor data. Files here are byte-exact evidence
(hashed into manifests, digested in golden fixtures); the formatter leaves them alone
(`biome.json` excludes `repro/fixtures`).

| Path                               | Content                                                                          | Regenerate                                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `golden/<env>/<signal>/<ctx>.json` | Golden record of one signal in one execution context, with its canonical SHA-256 | `nunchi golden --env ../envs/<env>.yaml --runs 3 --update`                                                     |
| `golden/<env>/meta.json`           | Provenance: image tag and ID, browser build, font digest, pending signals        | (same)                                                                                                         |
| `bundles/lab-chromium-segments/`   | Lab bundle with three segments (`full`, `delta` of `env.navigator`, `heartbeat`) | `nunchi run --env ../envs/chromium-linux-swiftshader.yaml --plan full,delta:env.navigator,heartbeat --out ...` |
| `client-part.vectors.json`         | Sessions, each with the client part that every bundle writer must make of it     | `uv run python tests/client_part_vectors.py`                                                                   |
| `manifest-text.vectors.json`       | Edited manifests and bundles with an envelope, for both verifiers to judge alike | `uv run python tests/manifest_text.py`                                                                         |
| `payload-depth-56.json`            | Payload 56 levels deep (ingest's limit), deepest in `env.navigator` languages    | `uv run python tests/payload_depth.py`                                                                         |
| `payload-size-16mib.json.gz`       | Session at the collect limits: 16 MiB body, nearly all `env.navigator` userAgent | `uv run python tests/collect_limits.py`                                                                        |

A golden record is a collector result without its timing (`ms`), blob references replaced by
content digests. It also leaves out the few raw values that a pinned environment does not fix, which
`UNPINNED_RAW` in `golden.py` lists: the host's memory and motion sensors, the clock and the
positions of the SDK's own code in a stack trace. `nunchi golden` compares records structurally and
prints the JSON pointer of every changed value; `load_fixtures` rejects files whose stored digest no
longer matches (edited by hand).

When a collector changes on purpose, regenerate with `--update` and review the diff: the change of
raw values is the reviewable part of the pull request.

`client-part.vectors.json` pins what a bundle's client part is made of
(docs/specs/evidence-bundle.md, "Client files"): sessions, as the payloads that ingest takes, each
with the `client/` files, segments and missing blobs of its bundle. They cover a blob of every
media type, a blob declared more than once, a session of heartbeats alone and uploads that never
arrive. The expected files follow from the spec, not from the assembler, so ingest's tests can run
the file too: in replay mode, the payloads sent in order must give exactly that client part.

`payload-depth-56.json` is a cross-component vector (docs/specs/evidence-bundle.md, "Limits on
bundle files"): ingest accepts it, the bundle files written from it nest at most 56 levels, and
every document built from it (derived files, the visitor report) must stay within 64 levels and
64 MiB. The repro tests check the bundle and the documents that the analysis package builds from
it, W5's and W9's (`tests/test_analysis_limits.py`).

`payload-size-16mib.json.gz` is the other vector of that section: a session at the collect limits
whose cited value is as large as those limits allow. The file is the request body gzip-compressed,
about 57 KB and far under the 4 MiB limit. The body is exactly 16 MiB, the most that a
decompressed body and the payloads of one session may hold: the payload's canonical JSON with no
line feed, nearly all of it the `userAgent` of `env.navigator`, which rules cite. Ingest accepts it,
the session then has no room for another payload, and the bundle files written from it stay within
64 MiB. Documents built from it must embed the user agent only in the digest form and keep one
analysis within 32 MiB; the same tests check the documents that the analysis package builds from
it. The gzip bytes depend on the zlib build, so the tests compare the body, and the generator
rewrites the file only when the body changes.
