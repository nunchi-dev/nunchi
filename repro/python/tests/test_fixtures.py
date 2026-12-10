"""The committed fixtures stay valid: schemas, integrity and golden digests."""

import gzip
import json
from pathlib import Path
from typing import Any

import collect_limits
import payload_depth
import pytest
from collect_limits import MAX_COMPRESSED_BODY_BYTES
from conftest import REPO_ROOT, SERVER
from jsonschema import Draft202012Validator, FormatChecker
from nunchi_analysis.contract import SIGNALS
from payload_depth import USER_AGENT, VECTOR
from referencing import Registry, Resource

from nunchi_repro.assemble import (
    MAX_BODY_BYTES,
    MAX_PAYLOAD_DEPTH,
    MAX_SESSION_BYTES,
    assemble,
    reingest,
)
from nunchi_repro.bundle import (
    MAX_JSON_DEPTH,
    MAX_JSON_FILE_BYTES,
    Bundle,
    BundleError,
    client_part,
    json_depth_ok,
)
from nunchi_repro.canonical import canonical_bytes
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


@pytest.mark.parametrize("vector", [payload_depth, collect_limits], ids=lambda v: v.__name__)
def test_the_vectors_hold_the_record_of_todays_collector(vector) -> None:
    # Adapters leave out a record of another version than theirs, extreme values and all, so a
    # vector that kept an old version would check nothing.
    golden = load_fixtures(FIXTURES / "golden" / "chromium-linux-swiftshader")
    record = golden.records[("env.navigator", "window")].record
    (result,) = vector.payload()["signals"]
    assert result["v"] == record["v"] == SIGNALS["env.navigator"]["version"]
    extreme = {name: record["raw"][name] for name in ("languages", "userAgent")}
    assert result["raw"] | extreme == record["raw"]


def test_the_bundle_written_from_the_vector_keeps_the_file_limits(tmp_path: Path) -> None:
    # Ingest's files nest at most 56 levels: 8 of the 64 remain for documents embedding a value
    # (PR #49). test_analysis_limits.py checks the documents the analysis builds from it.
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


def collect_limits_body() -> bytes:
    return gzip.decompress(collect_limits.VECTOR.read_bytes())


def test_the_collect_limits_vector_is_current() -> None:
    assert collect_limits_body() == collect_limits.body()


def test_the_collect_limits_vector_fills_a_session_with_one_cited_value() -> None:
    compressed = collect_limits.VECTOR.read_bytes()
    body = gzip.decompress(compressed)
    # Exactly the 16 MiB that a decompressed body and the payloads of one session may hold, and
    # compressed far under the 4 MiB that a compressed body may hold.
    assert len(body) == MAX_BODY_BYTES == MAX_SESSION_BYTES
    assert len(compressed) < MAX_COMPRESSED_BODY_BYTES // 16
    payload = json.loads(body)
    assert canonical_bytes(payload) == body  # both sizes that ingest counts are 16 MiB
    validator("collect-payload").validate(payload)
    (result,) = payload["signals"]
    assert result["id"] == "env.navigator"  # rules cite env.navigator/userAgent
    user_agent = result["raw"]["userAgent"]
    assert user_agent.startswith(USER_AGENT)
    assert len(body) - len(user_agent) < 4096  # the rest of an ordinary payload


def test_the_bundle_written_from_the_collect_limits_vector_keeps_the_file_limits(
    tmp_path: Path,
) -> None:
    # The files that ingest writes stay within 64 MiB; test_analysis_limits.py checks the
    # documents that the analysis builds from this bundle.
    body = collect_limits_body()
    payload = json.loads(body)
    received = ["2026-12-03T00:00:01.000Z"]
    bundle = assemble([payload], received_at=received, origin="lab", server=SERVER).write(
        tmp_path / "bundle"
    )
    assert not bundle.verify().problems
    stored = f"client/payloads/{payload['payloadId']}.json"
    assert bundle.read(stored) == body + b"\n"  # ingest stores the body with a line feed
    for entry in bundle.manifest["files"]:
        data = bundle.read(entry["path"])
        assert len(data) <= MAX_JSON_FILE_BYTES
        assert file_depth(entry["path"], data) <= MAX_JSON_DEPTH
    assert bundle.payloads() == [payload]
    assert bundle.signal_records() == payload["signals"]
    # Replayed, the envelope meets the same limits and rebuilds the client part byte for byte.
    assert client_part(reingest(bundle).manifest()) == client_part(bundle.manifest)


def test_a_payload_one_byte_larger_is_refused_as_ingest_refuses_it() -> None:
    larger = collect_limits.payload(MAX_BODY_BYTES + 1)
    with pytest.raises(BundleError, match=f"is {MAX_BODY_BYTES + 1} bytes, .* a request body"):
        assemble([larger], received_at=["2026-12-03T00:00:01.000Z"], origin="lab", server=SERVER)


def test_the_session_at_the_collect_limits_has_no_room_for_another_payload() -> None:
    payload = json.loads(collect_limits_body())
    heartbeat = payload | {
        "payloadId": "00000000-0000-4000-8000-000000000001",
        "mode": "heartbeat",
        "signals": [],
    }
    received = ["2026-12-03T00:00:01.000Z", "2026-12-03T00:00:02.000Z"]
    with pytest.raises(BundleError, match="413 session-full"):
        assemble([payload, heartbeat], received_at=received, origin="lab", server=SERVER)
    # A repeated send of the stored payload is a duplicate: it adds nothing and needs no room.
    writer = assemble([payload, payload], received_at=received, origin="lab", server=SERVER)
    assert [segment["payloadId"] for segment in writer.segments] == [payload["payloadId"]]
