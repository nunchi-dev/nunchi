import json
from pathlib import Path

import pytest
from synthetic import chrome_windows_session, navigator_raw, signal, write_bundle

from nunchi_analysis.contract import ContractError
from nunchi_analysis.evidence import BundleFormatError, evidence_from_payloads, load_bundle

EXAMPLES = Path(__file__).resolve().parents[2] / "schemas" / "examples"


def test_load_bundle_reads_client_server_and_network_files(tmp_path: Path) -> None:
    server = [signal("net.ip.intel", {"ip": "203.0.113.7", "country": "KR"}, ctx="server")]
    root = write_bundle(
        tmp_path / "b", chrome_windows_session(), server=server, network={"ja4": "t13d1516h2_x_y"}
    )
    evidence = load_bundle(root)
    assert evidence.session_id == "s_synthetic"
    assert evidence.manifest is not None and evidence.manifest.origin == "synthetic"
    assert evidence.raw("net.ip.intel") == {"ip": "203.0.113.7", "country": "KR"}
    assert evidence.network["ja4"] == "t13d1516h2_x_y"
    assert "env.screen" in evidence.signal_ids()


def test_last_record_per_context_wins_and_window_is_primary() -> None:
    first = signal("env.navigator", navigator_raw(language="en-US"))
    worker = signal("env.navigator", navigator_raw(language="de-DE"), ctx="worker")
    later = signal("env.navigator", navigator_raw(language="ko-KR"))
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload["signals"] = [worker, first, later]
    evidence = evidence_from_payloads([payload])
    records = evidence.records("env.navigator")
    assert list(records) == ["window", "worker"]
    assert evidence.raw("env.navigator")["language"] == "ko-KR"
    assert evidence.raw("env.navigator", ctx="worker")["language"] == "de-DE"


def test_failed_records_have_no_raw() -> None:
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    evidence = evidence_from_payloads([payload])
    assert evidence.primary("render.webgpu") is not None
    assert evidence.raw("render.webgpu") is None
    assert evidence.raw("hw.geolocation") is None


def test_payloads_from_different_sessions_are_rejected() -> None:
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    other = payload | {"sid": "s_other"}
    with pytest.raises(ContractError, match="several sessions"):
        evidence_from_payloads([payload, other])


def test_non_standard_json_constants_are_rejected(tmp_path: Path) -> None:
    root = write_bundle(tmp_path / "b", [signal("env.hardware", {"hardwareConcurrency": 8})])
    (root / "client" / "signals.jsonl").write_text(
        '{"id":"env.hardware","v":1,"ctx":"window","ok":true,"err":null,"ms":1,'
        '"raw":{"deviceMemory":NaN}}\n',
        encoding="utf-8",
    )
    with pytest.raises(BundleFormatError, match=r"signals\.jsonl:1"):
        load_bundle(root)


def test_unknown_signal_ids_are_reported_with_their_line(tmp_path: Path) -> None:
    root = write_bundle(tmp_path / "b", [signal("env.hardware", {}), {"id": "made.up", "v": 1}])
    with pytest.raises(BundleFormatError, match=r"signals\.jsonl:2: unknown signal id"):
        load_bundle(root)


def test_missing_client_records_are_an_error(tmp_path: Path) -> None:
    tmp_path.joinpath("empty").mkdir()
    with pytest.raises(BundleFormatError, match="missing"):
        load_bundle(tmp_path / "empty")
