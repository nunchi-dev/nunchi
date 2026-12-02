import json
from pathlib import Path

import pytest

import nunchi_analysis
from nunchi_analysis.contract import (
    REGISTRY_VERSION,
    SIGNAL_IDS,
    SIGNALS,
    BundleManifest,
    CollectPayload,
    ContractError,
    SignalResult,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
EXAMPLES = REPO_ROOT / "schemas" / "examples"


def load_example(name: str) -> dict:
    return json.loads((EXAMPLES / name).read_text(encoding="utf-8"))


def test_package_exposes_registry_version() -> None:
    assert nunchi_analysis.REGISTRY_VERSION == REGISTRY_VERSION


def test_registry_covers_the_80_catalog_items() -> None:
    assert len(SIGNAL_IDS) == 80
    assert len(set(SIGNAL_IDS)) == 80
    refs = {meta["catalog_ref"] for meta in SIGNALS.values()}
    assert len(refs) == 80


def test_collect_payload_example_parses() -> None:
    payload = CollectPayload.from_dict(load_example("collect-payload.example.json"))
    assert payload.registry_version == REGISTRY_VERSION
    by_id = {s.id: s for s in payload.signals}
    assert by_id["env.navigator"].raw["platform"] == "Linux x86_64"
    assert by_id["audio.offline.compressor"].stable_across_runs is True
    assert by_id["render.webgpu"].timed_out is True
    assert by_id["render.webgpu"].err is not None


def test_bundle_manifest_example_parses() -> None:
    manifest = BundleManifest.from_dict(load_example("evidence-bundle.manifest.example.json"))
    assert manifest.origin == "lab"
    assert ("net.tls.clienthello", 1) in manifest.collectors
    assert {f.role for f in manifest.files} == {
        "client-raw",
        "client-blob",
        "network-raw",
        "derived-cache",
    }


def test_unknown_signal_ids_are_rejected() -> None:
    with pytest.raises(ContractError, match="unknown signal id"):
        SignalResult.from_dict({"id": "made.up", "v": 1, "ctx": "window", "ok": True, "ms": 1})


def test_booleans_are_not_accepted_as_numbers() -> None:
    with pytest.raises(ContractError, match="boolean"):
        SignalResult.from_dict(
            {"id": "env.navigator", "v": True, "ctx": "window", "ok": True, "ms": 1}
        )
