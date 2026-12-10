# nunchi-analysis

Python package (`nunchi_analysis`) that turns evidence bundles into identifiers and verdicts:

- normalization and versioned derivations (always recomputable from raw records);
- hash layers L1–L4 (signal, browser, device, network) and visitor linking (L5);
- uniqueness metrics per operating system: share unique, Simpson index, single-measurement
  removal, cumulative uniqueness curves;
- cross-signal consistency rules (spoofing, automation, VPN and proxy indicators).

**Status: pre-alpha.** The public interfaces other tracks build on (normalization for the service
adapters, `recompute` for the reproducibility tools) are fixed in [docs/api.md](docs/api.md).

```sh
uv sync
uv run ruff format --check .
uv run ruff check .
uv run pytest
```
