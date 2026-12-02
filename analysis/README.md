# nunchi-analysis

Python package (`nunchi_analysis`) that turns evidence bundles into identifiers and verdicts:

- normalization and versioned derivations (always recomputable from raw records);
- hash layers L1–L4 (signal, browser, device, network) and visitor linking (L5);
- uniqueness metrics per operating system: share unique, Simpson index, single-measurement
  removal, cumulative uniqueness curves;
- cross-signal consistency rules (spoofing, automation, VPN and proxy indicators).

**Status: pre-alpha.** Only the contract models and generated registry constants exist; the
metrics, linking and rules are built by track W5.

```sh
uv sync
uv run ruff format --check .
uv run ruff check .
uv run pytest
```
