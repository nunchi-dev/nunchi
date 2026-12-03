# Fixtures

Lab and synthetic evidence only: never real-visitor data. Files here are byte-exact evidence
(hashed into manifests, digested in golden fixtures); the formatter leaves them alone
(`biome.json` excludes `repro/fixtures`).

| Path                               | Content                                                                          | Regenerate                                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `golden/<env>/<signal>/<ctx>.json` | Golden record of one signal in one execution context, with its canonical SHA-256 | `nunchi golden --env ../envs/<env>.yaml --runs 3 --update`                                                     |
| `golden/<env>/meta.json`           | Provenance: image tag and ID, browser build, font digest, pending signals        | (same)                                                                                                         |
| `bundles/lab-chromium-segments/`   | Lab bundle with three segments (`full`, `delta` of `env.navigator`, `heartbeat`) | `nunchi run --env ../envs/chromium-linux-swiftshader.yaml --plan full,delta:env.navigator,heartbeat --out ...` |
| `manifest-text.vectors.json`       | Edits of one sealed manifest that both bundle verifiers must judge alike         | `uv run python tests/manifest_text.py`                                                                         |
| `payload-depth-56.json`            | Payload 56 levels deep (ingest's limit), deepest in `env.navigator` languages    | `uv run python tests/payload_depth.py`                                                                         |

A golden record is a collector result without its timing (`ms`), blob references replaced by
content digests. `nunchi golden` compares records structurally and prints the JSON pointer of every
changed value; `load_fixtures` rejects files whose stored digest no longer matches (edited by
hand).

When a collector changes on purpose, regenerate with `--update` and review the diff: the change of
raw values is the reviewable part of the pull request.

`payload-depth-56.json` is a cross-component vector (docs/specs/evidence-bundle.md, "Limits on
bundle files"): ingest accepts it, the bundle files written from it nest at most 56 levels, and
every document built from it (derived files, the visitor report) must stay within 64 levels and
64 MiB. The repro tests check the bundle; the check of derived documents follows W5's recompute
and W9's adapters onto `main`.
