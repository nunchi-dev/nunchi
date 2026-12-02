import json

import pytest
from conftest import make_payload, navigator_result

from nunchi_repro.diff import diff_bundles, json_changes, latest_records, pointer


def test_json_changes_reports_leaf_paths() -> None:
    before = {"a": 1, "b": [1, 2], "c": {"x": "y"}, "d": True}
    after = {"a": 1.0, "b": [1, 3, 4], "c": {}, "d": 1, "e": None}
    changes = {(c.path, c.kind) for c in json_changes(before, after)}
    assert changes == {
        ("/b/1", "changed"),
        ("/b/2", "added"),
        ("/c/x", "removed"),
        ("/d", "changed"),
        ("/e", "added"),
    }


@pytest.mark.parametrize("separator", [0x85, 0x2028, 0x2029, 0x0B, 0x0C, 0x1C])
def test_records_holding_line_separators_stay_whole(write_bundle, separator: int) -> None:
    # Canonical JSON writes these characters literally; only a line feed ends a JSON Lines record.
    agent = f"Mozilla/5.0 {chr(separator)} spoofed"
    before = write_bundle([make_payload([navigator_result(userAgent=agent)])])
    after = write_bundle([make_payload([navigator_result(userAgent=agent, platform="Win32")])])
    (record,) = before.signal_records()
    assert record["raw"]["userAgent"] == agent
    result = diff_bundles(before, after)
    assert not result.identical
    assert "/raw/platform" in result.render()


def test_pointer_escapes_rfc6901() -> None:
    assert pointer(["a/b", "c~d", 0]) == "/a~1b/c~0d/0"


def test_latest_record_per_signal_and_context_wins() -> None:
    records = [navigator_result(), navigator_result("worker"), navigator_result(platform="x")]
    latest = latest_records(records)
    assert latest[("env.navigator", "window")]["raw"]["platform"] == "x"
    assert len(latest) == 2


def test_identical_runs_differ_only_in_timing(write_bundle) -> None:
    a = write_bundle([make_payload([navigator_result()])])
    b = write_bundle([make_payload([navigator_result() | {"ms": 9.9}])])
    assert diff_bundles(a, b).identical
    timed = diff_bundles(a, b, include_timing=True)
    assert not timed.identical
    assert [c.path for c in timed.signals[0].changes] == ["/ms"]


def test_changed_added_and_removed_signals(write_bundle) -> None:
    a = write_bundle([make_payload([navigator_result()])])
    b = write_bundle(
        [make_payload([navigator_result(languages=["de-DE"]), navigator_result("worker")])],
        extra={"network/h1-request.bin": b"GET / HTTP/1.1\r\n\r\n"},
    )
    result = diff_bundles(a, b)
    statuses = {(s.signal, s.ctx): s.status for s in result.signals}
    assert statuses == {
        ("env.navigator", "window"): "changed",
        ("env.navigator", "worker"): "added",
    }
    assert [(f.path, f.status) for f in result.files] == [("network/h1-request.bin", "added")]
    rendered = result.render()
    assert "/raw/languages/0" in rendered
    assert result.to_json()["identical"] is False


def test_derived_files_are_compared_structurally(write_bundle) -> None:
    a = write_bundle([make_payload([])], extra={"derived/fingerprints.json": b'{"x":1}\n'})
    b = write_bundle([make_payload([])], extra={"derived/fingerprints.json": b'{"x":2}\n'})
    (item,) = diff_bundles(a, b).files
    assert item.status == "changed"
    assert [c.path for c in item.changes] == ["/x"]


def test_server_records_are_compared_too(write_bundle) -> None:
    def server_bundle(raw: dict) -> object:
        record = {"id": "net.tcp.syn", "v": 1, "ctx": "server", "ok": True, "err": None, "ms": 0}
        line = json.dumps(record | {"raw": raw}) + "\n"
        return write_bundle([make_payload([])], extra={"network/signals.jsonl": line.encode()})

    a = server_bundle({"ttl": 64, "mss": 1460})
    b = server_bundle({"ttl": 128, "mss": 1460})
    (item,) = [s for s in diff_bundles(a, b).signals if s.signal == "net.tcp.syn"]
    assert (item.ctx, item.status) == ("server", "changed")
    assert [c.path for c in item.changes] == ["/raw/ttl"]
