# nunchi-analysis

Python package (`nunchi_analysis`) that turns evidence bundles into identifiers and verdicts:

- normalization and versioned derivations (always recomputable from raw records);
- hash layers L1–L4 (signal, browser, device, network) and visitor linking (L5);
- uniqueness metrics per operating system: share unique, Simpson index, single-measurement
  removal, cumulative uniqueness curves;
- cross-signal consistency rules (spoofing, automation, VPN and proxy indicators);
- the analysis worker, which does all this for the bundles of a capture server.

**Status: pre-alpha.** The public interfaces other tracks build on (normalization for the service
adapters, `recompute` for the reproducibility tools) are fixed in [docs/api.md](docs/api.md).

```sh
uv sync
uv run ruff format --check .
uv run ruff check .
uv run pytest
```

## The analysis worker

The worker gives the capture server what its reports lack without it: `verdicts`, `adapters` and
`uniqueness`. Start `nunchi-server` with `-admin-listen 127.0.0.1:9443`, then:

```sh
uv run nunchi-analysis-worker --admin-url http://127.0.0.1:9443
```

or build an image of it with `docker build -t nunchi-analysis-worker analysis`. Options, tokens and
TLS, what it keeps and forgets, and how it treats bundles: [docs/worker.md](docs/worker.md).
