"""The memory ``load_bundle`` takes (issue #61).

A hand-crafted bundle can hold any amount of memory in the files analysis reads: parsed JSON of
tiny values takes up to 40 times its text. ``load_bundle`` keeps only what analysis uses of the
envelopes and of the records of unregistered ids, and an optional ``memory_budget`` refuses a
bundle before it parses a file that would take it past the budget.
"""

import gc
import json
import tracemalloc
from pathlib import Path
from typing import Any

import pytest
from synthetic import signal, write_bundle

from nunchi_analysis import evidence as evidence_module
from nunchi_analysis.evidence import (
    BundleFormatError,
    BundleTooLargeError,
    StoredRecord,
    evidence_from_payloads,
    load_bundle,
    parse_cost,
    read_json,
)

EXAMPLES = Path(__file__).resolve().parents[2] / "schemas" / "examples"


def example_payload(payload_id: str = "p1", started: str = "2026-12-02T09:00:00.000Z") -> dict:
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload.update(payloadId=payload_id, startedAt=started)
    return payload


def _held_after(call: Any) -> tuple[Any, int]:
    """What ``call`` returns, and the memory still allocated once it returned."""
    gc.collect()
    tracemalloc.start()
    try:
        value = call()
        gc.collect()
        return value, tracemalloc.get_traced_memory()[0]
    finally:
        tracemalloc.stop()


def _parse_peak(data: bytes) -> int:
    gc.collect()
    tracemalloc.start()
    try:
        value = read_json(data)
        peak = tracemalloc.get_traced_memory()[1]
        del value
        return peak
    finally:
        tracemalloc.stop()


def test_envelopes_keep_only_the_fields_analysis_reads(tmp_path: Path) -> None:
    payload = example_payload()
    payload["skipped"] = [{"id": "render.webgpu", "reason": "unsupported"}]
    payload["page"] = {"origin": "https://lab.example", "path": "/", "extra": [1, 2]}
    payload["extra"] = [{"": 0}] * 1000  # a member the schema does not name
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})], envelopes=[payload])
    for evidence in (load_bundle(root), evidence_from_payloads([payload])):
        (kept,) = evidence.envelopes
        assert dict(kept) == {
            "payloadVersion": 1,
            "sid": payload["sid"],
            "nonce": payload["nonce"],
            "payloadId": "p1",
            "attempt": 1,
            "mode": payload["mode"],
            "planId": payload["planId"],
            "envDigest": payload["envDigest"],
            "sdk": payload["sdk"],
            "registryVersion": payload["registryVersion"],
            "consentLevel": payload["consentLevel"],
            "startedAt": "2026-12-02T09:00:00.000Z",
            "finishedAt": payload["finishedAt"],
            "page": {"origin": "https://lab.example", "path": "/"},
        }
        assert [(s.signal_id, s.reason) for s in evidence.skips] == [
            ("render.webgpu", "unsupported")
        ]


def test_an_envelope_field_of_another_type_is_left_out(tmp_path: Path) -> None:
    payload = example_payload()
    payload.update(nonce={"not": "a string"}, page={"origin": 7, "path": "/"}, sdk="0.0.0")
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})], envelopes=[payload])
    (kept,) = load_bundle(root).envelopes
    assert "nonce" not in kept and "sdk" not in kept
    assert kept["page"] == {"path": "/"}
    assert load_bundle(root).record_nonces == {}  # as before: a nonce that is no string is none


def test_many_large_envelopes_leave_only_their_fields_behind(tmp_path: Path) -> None:
    """Before #61, every envelope kept all but its signals: three envelopes of 0.7 MiB of tiny
    objects held about 60 MB once loaded."""
    envelopes = []
    for number in range(3):
        payload = example_payload(f"p{number}", f"2026-12-02T09:0{number}:00.000Z")
        payload["extra"] = [{"": 0}] * 100_000
        envelopes.append(payload)
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})], envelopes=envelopes)
    evidence, held = _held_after(lambda: load_bundle(root))
    assert [e["payloadId"] for e in evidence.envelopes] == ["p0", "p1", "p2"]
    assert held < 2 * 1024 * 1024


def test_records_of_unregistered_ids_are_kept_as_stored(tmp_path: Path) -> None:
    unknown = {"id": "made.up", "v": 1, "ctx": "window", "ok": True, "ms": 1, "raw": [{"": 0}] * 50}
    root = write_bundle(tmp_path / "b", [signal("env.intl", {}), unknown])
    (item,) = load_bundle(root).unknown
    assert isinstance(item, StoredRecord)
    assert dict(item) == unknown
    assert item == unknown
    assert item["id"] == "made.up" and len(item) == len(unknown) and list(item) == list(unknown)
    assert "made.up" in repr(item)


def test_records_of_unregistered_ids_hold_about_their_text(tmp_path: Path) -> None:
    unknown = {"id": "made.up", "v": 1, "ctx": "window", "ok": True, "ms": 1}
    lines = [dict(unknown, raw=[{"": 0}] * 20_000) for _ in range(20)]
    root = write_bundle(tmp_path / "b", [signal("env.intl", {}), *lines])
    text = (root / "client" / "signals.jsonl").stat().st_size
    evidence, held = _held_after(lambda: load_bundle(root))
    assert len(evidence.unknown) == 20
    assert held < 2 * text  # parsed, they took about 27 times their text


SHAPES = {
    "nested objects": "[" + ",".join('{"":' * 60 + "0" + "}" * 60 for _ in range(2000)) + "]",
    "tiny objects": "[" + ",".join('{"":0}' for _ in range(100_000)) + "]",
    "named members": "{" + ",".join(f'"k{i}":0' for i in range(100_000)) + "}",
    "empty arrays": "[" + ",".join("[]" for _ in range(100_000)) + "]",
    "short strings": "[" + ",".join('"ab"' for _ in range(100_000)) + "]",
    "wide strings": "[" + ",".join('"a\U0001f600"' for _ in range(100_000)) + "]",
    "escaped strings": "[" + ",".join('"\\\\\\"\\u00e9"' for _ in range(100_000)) + "]",
    "numbers": "[" + ",".join(str(1000 + i) + ".5" for i in range(100_000)) + "]",
    "a record": json.dumps(
        signal("env.navigator", {"plugins": [{"name": "PDF Viewer", "n": i} for i in range(5000)]})
    ),
}


@pytest.mark.parametrize("name", SHAPES)
def test_parse_cost_bounds_what_parsing_takes(name: str) -> None:
    data = SHAPES[name].encode("utf-8")
    needed = _parse_peak(data) + len(data)
    assert needed <= parse_cost(data) <= 4 * needed


def test_parse_cost_counts_no_element_inside_strings() -> None:
    """A long user agent of commas is one string (review analysis-rules-verdicts-r5-1)."""
    data = ('{"userAgent":"' + "," * 2**20 + '"}').encode()
    assert parse_cost(data) < 4 * len(data)


def test_parse_cost_follows_strings_across_its_slices(monkeypatch: pytest.MonkeyPatch) -> None:
    data = json.dumps([{"a,b": "c{d", "e": ["f:g", 1]}] * 200).encode()
    expected = parse_cost(data)
    monkeypatch.setattr(evidence_module, "_COST_SLICE", 7)
    assert parse_cost(data) == expected


def test_a_memory_budget_refuses_a_bundle_before_parsing_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    records = [signal("env.navigator", {"x": [{"": 0}] * 50_000})]
    root = write_bundle(tmp_path / "b", records)
    parsed: list[int] = []
    original = evidence_module.read_json
    monkeypatch.setattr(
        evidence_module, "read_json", lambda text: parsed.append(len(text)) or original(text)
    )
    with pytest.raises(BundleTooLargeError, match=r"signals\.jsonl") as raised:
        load_bundle(root, memory_budget=4 * 1024 * 1024)
    assert isinstance(raised.value, BundleFormatError)
    assert max(parsed) < 64 * 1024  # the manifest, not the records
    loaded = load_bundle(root, memory_budget=1024**3)
    assert loaded.raw("env.navigator") == load_bundle(root).raw("env.navigator")


def test_a_memory_budget_counts_what_earlier_files_hold(tmp_path: Path) -> None:
    root = write_bundle(
        tmp_path / "b",
        [signal("env.navigator", {"x": [{"": 0}] * 20_000})],
        network={"x": [{"": 0}] * 20_000},
    )
    client = parse_cost((root / "client" / "signals.jsonl").read_bytes())
    network = parse_cost((root / "derived" / "network.json").read_bytes())
    with pytest.raises(BundleTooLargeError, match=r"network\.json"):
        load_bundle(root, memory_budget=client + network)
    load_bundle(root, memory_budget=3 * (client + network))


@pytest.mark.parametrize("budget", [0, -1, 1.5, True])
def test_a_memory_budget_is_a_positive_number_of_bytes(tmp_path: Path, budget: Any) -> None:
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})])
    with pytest.raises(ValueError, match="memory_budget"):
        load_bundle(root, memory_budget=budget)
