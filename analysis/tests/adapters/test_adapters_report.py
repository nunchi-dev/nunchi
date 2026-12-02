"""The visitor report's adapters[] section, bundle loading and record selection."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

import pytest

from nunchi_analysis.adapters.evidence import RawEvidence
from nunchi_analysis.adapters.report import INLINE_LIMIT, adapters_report, report_reason

Chromium = tuple[RawEvidence, dict[str, Any]]
GOLDEN = Path(__file__).parent / "fixtures" / "golden"

NETWORK = {
    "algorithms": {"akamaiH2": "akamai-h2-v1", "ja4": "ja4-v1", "ja4t": "ja4t-v1"},
    "derivedVersion": 1,
    "values": {
        "akamaiH2": "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p",
        "ja4": "t13d1516h2_8daaf6152771_e5627efa2ab1",
    },
}


def test_report_lists_client_network_and_model_entries(chromium: Chromium) -> None:
    evidence, expected = chromium
    entries = adapters_report(evidence.replace(network=NETWORK))
    ids = [e["id"] for e in entries]
    assert ids == [
        "fingerprintjs-v1",
        "thumbmarkjs-v1",
        "clientjs-v1",
        "ja4-v1",
        "akamai-h2-v1",
        "ja4t-v1",
        "fingerprint-pro-model-v1",
        "signifyd-model-v1",
        "akamai-bot-manager-model-v1",
        "human-security-model-v1",
        "sift-science-model-v1",
        "fingerprint-pro-matching-v1",
    ]
    by_id = {e["id"]: e for e in entries}
    fpjs = by_id["fingerprintjs-v1"]
    assert fpjs["value"] == expected["fingerprintjs"]["visitorId"]
    assert (fpjs["fidelity"], fpjs["layer"], fpjs["missing"]) == ("A", "client", [])
    assert fpjs["target"]["version"] == "5.3.0"
    canvas = fpjs["components"]["canvas"]
    assert set(canvas) == {"$digest", "bytes"} and canvas["bytes"] > INLINE_LIMIT
    assert fpjs["components"]["timezone"] == "UTC"
    ja4 = by_id["ja4-v1"]
    assert (ja4["layer"], ja4["value"]) == ("network", NETWORK["values"]["ja4"])
    assert by_id["ja4t-v1"]["value"] is None
    assert by_id["ja4t-v1"]["missing"] == [
        {"signal": "net.tcp.syn", "reason": "unavailable", "detail": "not-computed"}
    ]
    model = by_id["akamai-bot-manager-model-v1"]
    assert (model["fidelity"], model["layer"], model["value"]) == ("B", "model", None)
    assert model["missing"] == [
        {
            "signal": "net.http.headers",
            "reason": "unavailable",
            "detail": "not-collected",
            "component": "Accept-Language",
        }
    ]
    assert "upper-bound model, not a real vendor ID" in model["notes"]
    assert by_id["fingerprint-pro-matching-v1"]["fidelity"] == "C"
    json.dumps(entries)  # the section is plain JSON


def test_disabled_network_adapters_are_not_listed(chromium: Chromium) -> None:
    evidence, _ = chromium
    network = {**NETWORK, "algorithms": {"ja4": "ja4-v1"}}
    ids = [e["id"] for e in adapters_report(evidence.replace(network=network))]
    assert "ja4t-v1" not in ids and "akamai-h2-v1" not in ids
    without = [e["id"] for e in adapters_report(evidence)]
    assert not any(e.startswith(("ja4", "akamai-h2")) for e in without)


@pytest.mark.parametrize(
    ("reason", "expected"),
    [
        ("not-collected", "unavailable"),
        ("skipped:consent", "consent"),
        ("skipped:permission", "consent"),
        ("skipped:unsupported", "unsupported"),
        ("skipped:secure-context", "unavailable"),
        ("failed:TimeoutError", "error"),
        ("field-missing", "error"),
        ("blob-missing", "error"),
    ],
)
def test_gap_reasons_map_to_the_report_vocabulary(reason: str, expected: str) -> None:
    assert report_reason(reason) == expected


def _bundle_from_golden(engine: str, target: Path) -> None:
    source = GOLDEN / engine
    payload = json.loads((source / "payload.json").read_text(encoding="utf-8"))
    client = target / "client"
    (client / "blobs").mkdir(parents=True)
    lines = [json.dumps(signal) for signal in payload["signals"]]
    (client / "signals.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    skipped = [json.dumps(entry) for entry in payload["skipped"]]
    (client / "skipped.jsonl").write_text("".join(s + "\n" for s in skipped), encoding="utf-8")
    for blob in (source / "blobs").iterdir():
        shutil.copy(blob, client / "blobs" / blob.name)
    (target / "derived").mkdir()
    (target / "derived" / "network.json").write_text(json.dumps(NETWORK), encoding="utf-8")


def test_bundles_load_like_payloads(tmp_path: Path) -> None:
    _bundle_from_golden("webkit", tmp_path)
    evidence = RawEvidence.from_bundle(tmp_path)
    expected = json.loads((GOLDEN / "webkit" / "expected.json").read_text(encoding="utf-8"))
    entries = {e["id"]: e for e in adapters_report(evidence)}
    assert entries["fingerprintjs-v1"]["value"] == expected["fingerprintjs"]["visitorId"]
    assert entries["thumbmarkjs-v1"]["value"] == expected["thumbmarkjs"]["thumbmark"]
    assert entries["clientjs-v1"]["value"] == str(expected["clientjs"]["fingerprint"])
    assert entries["ja4-v1"]["value"] == NETWORK["values"]["ja4"]


def test_golden_blob_refs_are_content_addresses() -> None:
    for engine in ("chromium", "firefox", "webkit"):
        payload = json.loads((GOLDEN / engine / "payload.json").read_text(encoding="utf-8"))
        assert all(blob["ref"] == blob["sha256"] for blob in payload["blobs"])
        known = {blob["sha256"] for blob in payload["blobs"]}
        for signal in payload["signals"]:
            assert set(signal.get("blobRefs", ())) <= known


def _navigator(platform: str, ctx: str = "window") -> dict[str, Any]:
    return {
        "id": "env.navigator",
        "v": 1,
        "ctx": ctx,
        "ok": True,
        "err": None,
        "ms": 1,
        "raw": {"platform": platform},
    }


def test_last_record_wins_and_window_is_preferred() -> None:
    first = {"signals": [_navigator("A"), _navigator("worker", ctx="worker")]}
    second = {"signals": [_navigator("B")], "skipped": [{"id": "env.uach", "reason": "consent"}]}
    evidence = RawEvidence.from_payloads([first, second])
    assert evidence.signals["env.navigator"].raw == {"platform": "B"}
    assert evidence.skipped == {"env.uach": "consent"}
    only_worker = RawEvidence.from_payloads([{"signals": [_navigator("w", ctx="worker")]}])
    assert only_worker.signals["env.navigator"].ctx == "worker"
