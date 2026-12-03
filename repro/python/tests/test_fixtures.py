"""The committed fixtures stay valid: schemas, integrity and golden digests."""

import json
from pathlib import Path
from typing import Any

import payload_depth
import pytest
from conftest import REPO_ROOT, SERVER
from jsonschema import Draft202012Validator, FormatChecker
from payload_depth import VECTOR
from referencing import Registry, Resource

from nunchi_repro.assemble import MAX_PAYLOAD_DEPTH, assemble
from nunchi_repro.bundle import (
    MAX_JSON_DEPTH,
    MAX_JSON_FILE_BYTES,
    Bundle,
    BundleError,
    json_depth_ok,
)
from nunchi_repro.golden import golden_signal_ids, load_fixtures

FIXTURES = REPO_ROOT / "repro" / "fixtures"
BUNDLES = sorted(p.parent for p in (FIXTURES / "bundles").glob("*/manifest.json"))


def validator(name: str) -> Draft202012Validator:
    schemas = {
        path.name: json.loads(path.read_text(encoding="utf-8"))
        for path in (REPO_ROOT / "schemas").glob("*.schema.json")
    }
    registry = Registry().with_resources(
        (schema["$id"], Resource.from_contents(schema)) for schema in schemas.values()
    )
    return Draft202012Validator(
        schemas[f"{name}.schema.json"], registry=registry, format_checker=FormatChecker()
    )


def test_there_are_bundle_fixtures() -> None:
    assert BUNDLES


@pytest.mark.parametrize("root", BUNDLES, ids=lambda p: p.name)
def test_bundle_fixtures_are_valid_and_intact(root: Path) -> None:
    bundle = Bundle.open(root)
    validator("evidence-bundle").validate(bundle.manifest)
    assert bundle.manifest["origin"] in {"lab", "synthetic"}  # never visitor data
    report = bundle.verify()
    assert report.ok, report.problems
    payload_validator = validator("collect-payload")
    payloads = bundle.payloads()
    assert [p["payloadId"] for p in payloads] == [
        s["payloadId"] for s in bundle.manifest["segments"]
    ]
    for payload in payloads:
        payload_validator.validate(payload)


def test_golden_fixtures_load_and_stay_in_scope() -> None:
    scope = set(golden_signal_ids())
    for env_dir in sorted((FIXTURES / "golden").iterdir()):
        if not env_dir.is_dir():
            continue
        golden = load_fixtures(env_dir)  # checks every stored digest
        assert golden.records, env_dir
        assert {signal for signal, _ in golden.records} <= scope
        assert (REPO_ROOT / "repro" / "envs" / f"{env_dir.name}.yaml").is_file()


def deepest(value: Any, path: tuple[Any, ...] = ()) -> tuple[int, tuple[Any, ...]]:
    """How deep ``value`` nests arrays and objects, and the path of its deepest one."""
    if isinstance(value, dict):
        children = list(value.items())
    elif isinstance(value, list):
        children = list(enumerate(value))
    else:
        return 0, path
    best = (1, path)
    for key, child in children:
        depth, where = deepest(child, (*path, key))
        if depth + 1 > best[0]:
            best = (depth + 1, where)
    return best


def file_depth(path: str, data: bytes) -> int:
    texts = data.split(b"\n") if path.endswith(".jsonl") else [data]
    return max(deepest(json.loads(text))[0] for text in texts if text.strip())


def test_the_payload_depth_vector_is_current() -> None:
    assert VECTOR.read_text(encoding="utf-8") == payload_depth.text()


def test_the_vector_nests_exactly_as_deep_as_ingest_accepts() -> None:
    text = VECTOR.read_text(encoding="utf-8")
    assert json_depth_ok(text, MAX_PAYLOAD_DEPTH)
    assert not json_depth_ok(text, MAX_PAYLOAD_DEPTH - 1)
    validator("collect-payload").validate(json.loads(text))


def test_the_vectors_deepest_value_is_one_rules_cite_and_adapters_copy() -> None:
    payload = json.loads(VECTOR.read_text(encoding="utf-8"))
    depth, path = deepest(payload)
    assert depth == MAX_PAYLOAD_DEPTH
    assert path[:5] == ("signals", 0, "raw", "languages", 1)
    assert payload["signals"][0]["id"] == "env.navigator"  # R09 cites it, the adapters copy it


def test_the_bundle_written_from_the_vector_keeps_the_file_limits(tmp_path: Path) -> None:
    # Ingest's files nest at most 56 levels: 8 of the 64 remain for documents embedding a value.
    # The derived documents that W5's recompute and W9's adapters build from this bundle are to be
    # checked against the same limits once those producers are on main (PR #49).
    payload = json.loads(VECTOR.read_text(encoding="utf-8"))
    received = ["2026-12-03T00:00:01.000Z"]
    bundle = assemble([payload], received_at=received, origin="lab", server=SERVER).write(
        tmp_path / "bundle"
    )
    assert not bundle.verify().problems
    stored = f"client/payloads/{payload['payloadId']}.json"
    assert bundle.read(stored) == VECTOR.read_bytes()
    depths = {}
    for entry in bundle.manifest["files"]:
        data = bundle.read(entry["path"])
        assert len(data) <= MAX_JSON_FILE_BYTES
        depths[entry["path"]] = file_depth(entry["path"], data)
    assert depths == {stored: MAX_PAYLOAD_DEPTH, "client/signals.jsonl": MAX_PAYLOAD_DEPTH - 2}
    assert max(depths.values()) + 8 == MAX_JSON_DEPTH
    assert bundle.payloads() == [payload]
    assert bundle.signal_records() == payload["signals"]


def test_a_payload_one_level_deeper_is_refused_as_ingest_refuses_it() -> None:
    deeper = payload_depth.payload(MAX_PAYLOAD_DEPTH + 1)
    with pytest.raises(BundleError, match="deeper than 56 levels"):
        assemble([deeper], received_at=["2026-12-03T00:00:01.000Z"], origin="lab", server=SERVER)
