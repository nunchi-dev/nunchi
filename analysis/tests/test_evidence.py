import json
import os
import tracemalloc
from pathlib import Path
from typing import Any

import pytest
from synthetic import chrome_windows_session, navigator_raw, signal, write_bundle

from nunchi_analysis import evidence as evidence_module
from nunchi_analysis.contract import ContractError
from nunchi_analysis.evidence import (
    MAX_JSON_DEPTH,
    BundleFormatError,
    evidence_from_payloads,
    load_bundle,
    merge_skip_reasons,
    read_bundle_file,
    read_json,
)
from nunchi_analysis.recompute import recompute, verify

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


def test_a_client_record_never_hides_a_server_capture() -> None:
    """Review analysis-core-1: a client-sent net.tcp.syn must not replace the server's SYN."""
    forged = signal("net.tcp.syn", {"ttl": 64}, ctx="window")
    captured = signal("net.tcp.syn", {"ttl": 116}, ctx="server")
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload["signals"] = [forged]
    evidence = evidence_from_payloads([payload], server_signals=[captured])
    assert evidence.primary("net.tcp.syn").ctx == "server"
    assert evidence.raw("net.tcp.syn") == {"ttl": 116}
    assert list(evidence.records("net.tcp.syn")) == ["server"]
    assert [(r.id, r.ctx) for r in evidence.set_aside] == [("net.tcp.syn", "window")]
    assert all(r.id != "net.tcp.syn" or r.ctx == "server" for r in evidence.signals)


def test_client_files_cannot_claim_the_server_context(tmp_path: Path) -> None:
    forged = signal("net.ip.intel", {"hosting": False}, ctx="server")
    captured = signal("net.ip.intel", {"hosting": True}, ctx="server")
    root = write_bundle(tmp_path / "b", [forged], server=[captured])
    evidence = load_bundle(root)
    assert evidence.raw("net.ip.intel") == {"hosting": True}
    assert [r.raw for r in evidence.set_aside] == [{"hosting": False}]


def test_signals_the_client_may_also_send_keep_both_contexts_server_first() -> None:
    client = signal("net.rtt", {"rttMs": 40}, ctx="window")  # registry contexts: server, window
    server = signal("net.rtt", {"tcpInfo": []}, ctx="server")
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload["signals"] = [client]
    evidence = evidence_from_payloads([payload], server_signals=[server])
    assert list(evidence.records("net.rtt")) == ["server", "window"]
    assert evidence.set_aside == ()


def test_a_shared_worker_snapshot_is_its_own_context() -> None:
    dedicated = signal(
        "engine.context-consistency",
        {"globalScope": "[object DedicatedWorkerGlobalScope]", "userAgent": "A"},
        ctx="worker",
    )
    shared = signal(
        "engine.context-consistency",
        {"globalScope": "[object SharedWorkerGlobalScope]", "userAgent": "B"},
        ctx="worker",
    )
    window = signal("engine.context-consistency", {"globalScope": "[object Window]"})
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload["signals"] = [shared, dedicated, window]
    evidence = evidence_from_payloads([payload])
    records = evidence.records("engine.context-consistency")
    assert list(records) == ["window", "worker", "sharedworker"]
    assert evidence.raw("engine.context-consistency", ctx="sharedworker")["userAgent"] == "B"
    assert evidence.raw("engine.context-consistency", ctx="worker")["userAgent"] == "A"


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


def test_records_of_unregistered_ids_are_kept_aside(tmp_path: Path) -> None:
    """Review analysis-core-4: one unknown id must not make the whole bundle unreadable."""
    unknown = {"id": "made.up", "v": 1, "ctx": "window", "ok": True, "err": None, "ms": 1}
    root = write_bundle(tmp_path / "b", [signal("env.hardware", {}), unknown])
    evidence = load_bundle(root)
    assert evidence.signal_ids() == ("env.hardware",)
    assert [dict(item) for item in evidence.unknown] == [unknown]
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload["signals"] = [*payload["signals"], unknown]
    from_payload = evidence_from_payloads([payload])
    assert [item["id"] for item in from_payload.unknown] == ["made.up"]


@pytest.mark.parametrize("separator", [0x2028, 0x2029, 0x85])
def test_line_separators_inside_strings_do_not_split_records(
    tmp_path: Path, separator: int
) -> None:
    """Review analysis-core-3: canonical JSON writes these characters literally in strings."""
    zone = "Asia" + chr(separator) + "Seoul"
    records = [signal("env.intl", {"timeZone": zone}), signal("env.hardware", {})]
    root = write_bundle(tmp_path / "b", records)
    assert chr(separator).encode("utf-8") in (root / "client" / "signals.jsonl").read_bytes()
    evidence = load_bundle(root)
    assert evidence.raw("env.intl") == {"timeZone": zone}
    assert evidence.signal_ids() == ("env.hardware", "env.intl")


LF = bytes([10])
BASE_LINE = {"id": "env.hardware", "v": 1, "ctx": "window", "ok": True, "err": None, "ms": 1}
RAW_PREFIX = b'{"id":"env.hardware","v":1,"ctx":"window","ok":true,"err":null,"ms":1,"raw":'


@pytest.mark.parametrize(
    "line",
    [
        json.dumps(BASE_LINE | {"runs": None}).encode(),
        json.dumps(BASE_LINE | {"ok": False, "err": "boom"}).encode(),
        json.dumps(BASE_LINE | {"ok": False, "err": {"name": "X"}}).encode(),
        json.dumps(BASE_LINE | {"rawRuns": 5}).encode(),
        json.dumps(BASE_LINE).encode() + bytes([0xFF]),
        RAW_PREFIX + b'{"a":1e400}}',
        RAW_PREFIX + b'{"a":"' + bytes([92]) + b'ud800"}}',
        RAW_PREFIX + b'{"a":1' + b"0" * 400 + b"}}",
        RAW_PREFIX + b"[" * 5_000 + b"]" * 5_000 + b"}",
    ],
    ids=[
        "runs-null",
        "err-string",
        "err-without-message",
        "raw-runs-number",
        "invalid-utf8",
        "float-beyond-double",
        "unpaired-surrogate",
        "integer-beyond-double",
        "deep-nesting",
    ],
)
def test_malformed_records_are_bundle_format_errors(tmp_path: Path, line: bytes) -> None:
    """Review analysis-core-8: malformed input fails at load time, as a BundleFormatError."""
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})])
    (root / "client" / "signals.jsonl").write_bytes(line + b"\n")
    with pytest.raises(BundleFormatError, match=r"signals\.jsonl:1"):
        load_bundle(root)


def _nested(levels: int) -> list:
    value: list = []
    for _ in range(levels - 1):
        value = [value]
    return value


@pytest.mark.parametrize("levels", [MAX_JSON_DEPTH + 1, 900, 5_000])
def test_nesting_beyond_the_limit_is_a_bundle_format_error(tmp_path: Path, levels: int) -> None:
    """Review cross-derivation-path-5: one limit, well below Python's recursion limit."""
    inner = b"[" * (levels - 2) + b"]" * (levels - 2)  # the record and its raw are two levels
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})])
    (root / "client" / "signals.jsonl").write_bytes(RAW_PREFIX + b'{"n":' + inner + b"}}" + LF)
    with pytest.raises(BundleFormatError, match=f"deeper than {MAX_JSON_DEPTH} levels"):
        load_bundle(root)
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload["signals"] = [BASE_LINE | {"raw": {"n": _nested(levels - 3)}}]
    with pytest.raises(ContractError, match="deeper than"):
        evidence_from_payloads([payload])


def test_nesting_up_to_the_limit_loads(tmp_path: Path) -> None:
    inner = b"[" * (MAX_JSON_DEPTH - 2) + b"]" * (MAX_JSON_DEPTH - 2)
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})])
    (root / "client" / "signals.jsonl").write_bytes(RAW_PREFIX + b'{"n":' + inner + b"}}" + LF)
    assert load_bundle(root).raw("env.hardware") == {"n": _nested(MAX_JSON_DEPTH - 2)}


@pytest.mark.parametrize("stored", [b"not json", b"[]", b'"x"'])
def test_verify_reports_a_stored_file_that_is_not_json(tmp_path: Path, stored: bytes) -> None:
    """Review round 2, analysis-core-r2-2: also when verify reads the suite from that file."""
    root = write_bundle(tmp_path / "b", chrome_windows_session())
    derived = recompute(root, suite="derive-v1")
    for path, data in derived.files().items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_bytes(data)
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    manifest["algorithms"] = derived.algorithms()  # as the server records them, suite included
    (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (root / "derived" / "fingerprints.json").write_bytes(stored)
    for suite in ("derive-v1", None):  # None: the suite named by the manifest
        mismatches = verify(root, suite=suite)
        assert {(m.file, m.pointer) for m in mismatches} == {("derived/fingerprints.json", "")}
        if stored == b"not json":
            assert [m.stored for m in mismatches] == ["<not JSON>"]


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs POSIX FIFOs")
@pytest.mark.parametrize("name", ["derived/fingerprints.json", "manifest.json"])
def test_a_fifo_never_blocks_the_readers(tmp_path: Path, name: str) -> None:
    """Review round 3, analysis-core-r3-2: open() on a FIFO waits for a writer forever."""
    root = write_bundle(tmp_path / "b", chrome_windows_session())
    (root / name).unlink(missing_ok=True)
    (root / name).parent.mkdir(parents=True, exist_ok=True)
    os.mkfifo(root / name)
    with pytest.raises(BundleFormatError, match="not a regular file"):
        read_bundle_file(root, root / name)
    if name == "manifest.json":
        with pytest.raises(BundleFormatError, match="not a regular file"):
            load_bundle(root)
    else:
        mismatches = verify(root)  # the suite comes from the manifest or the latest
        assert ("derived/fingerprints.json", "<unreadable>") in {
            (m.file, m.stored) for m in mismatches
        }


def test_links_out_of_the_bundle_are_refused(tmp_path: Path) -> None:
    root = write_bundle(tmp_path / "b", chrome_windows_session())
    outside = tmp_path / "outside.json"
    outside.write_text("{}", encoding="utf-8")
    link = root / "derived" / "network.json"
    link.parent.mkdir(parents=True, exist_ok=True)
    try:
        link.symlink_to(outside)
    except OSError:  # Windows without the symlink privilege
        pytest.skip("cannot create symlinks here")
    with pytest.raises(BundleFormatError, match="outside the bundle"):
        load_bundle(root)


def test_oversized_bundle_files_are_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = write_bundle(tmp_path / "b", chrome_windows_session())
    monkeypatch.setattr(evidence_module, "MAX_BUNDLE_FILE_BYTES", 64)
    with pytest.raises(BundleFormatError, match="larger than 64 bytes"):
        load_bundle(root)
    monkeypatch.setattr(evidence_module, "_READ_CHUNK", 16)  # the limit holds across chunks
    with pytest.raises(BundleFormatError, match="larger than 64 bytes"):
        read_bundle_file(root, root / "manifest.json")


def _peak_bytes(call: Any) -> int:
    tracemalloc.start()
    try:
        call()
        return tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def test_reading_a_small_file_does_not_allocate_the_limit(tmp_path: Path) -> None:
    """Review round 4, analysis-core-r4-1: read(limit + 1) allocated the limit for every file."""
    root = write_bundle(tmp_path / "b", chrome_windows_session())
    manifest = root / "manifest.json"
    peak = _peak_bytes(lambda: read_bundle_file(root, manifest))
    assert peak < 4 * 1024 * 1024
    assert read_bundle_file(root, manifest) == manifest.read_bytes()
    big = root / "derived" / "big.bin"
    big.parent.mkdir(parents=True, exist_ok=True)
    big.write_bytes(bytes(range(256)) * 12_000)  # 3 MiB: several chunks
    assert read_bundle_file(root, big) == big.read_bytes()


def test_checking_a_wide_value_needs_no_memory_per_element() -> None:
    """Review round 4, analysis-core-r4-2: the walk kept a tuple per element."""
    wide = [[] for _ in range(200_000)]
    assert _peak_bytes(lambda: evidence_module._check_value(wide)) < 256 * 1024


def test_json_with_too_many_elements_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review round 4, analysis-core-r4-2: bytes alone do not bound the memory of parsed JSON."""
    monkeypatch.setattr(evidence_module, "MAX_JSON_ELEMENTS", 20)
    assert read_json("[" + "0," * 18 + "0]") == [0] * 19
    with pytest.raises(ValueError, match="more than 20 elements"):
        read_json("[" + "[]," * 12 + "[]]")
    with pytest.raises(ValueError, match="more than 20 elements"):
        read_json(b"[" + b"0," * 30 + b"0]")
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})])
    with pytest.raises(BundleFormatError, match="more than 20 elements"):
        load_bundle(root)


def test_payload_envelopes_are_limited_together(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})], envelopes=SEGMENTS)
    assert len(load_bundle(root).envelopes) == len(SEGMENTS) > 1
    assert all("signals" not in envelope for envelope in load_bundle(root).envelopes)
    sizes = [path.stat().st_size for path in (root / "client" / "payloads").glob("*.json")]
    largest = max(*sizes, *(p.stat().st_size for p in root.rglob("*") if p.is_file()))
    monkeypatch.setattr(evidence_module, "MAX_BUNDLE_FILE_BYTES", largest)  # each file fits
    assert sum(sizes) > largest
    with pytest.raises(BundleFormatError, match="payloads holds more than"):
        load_bundle(root)


def _count(path: Path) -> int:
    return evidence_module._elements(path.read_bytes())


def test_the_files_of_a_bundle_share_one_element_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review round 4, analysis-core-r4-2: the element limit held for each file alone, so a
    bundle of several files, each within it, could still exhaust memory."""
    captured = signal("net.tcp.syn", {"ttl": 116, "mss": 1460}, ctx="server")
    root = write_bundle(
        tmp_path / "b",
        chrome_windows_session(),
        server=[captured],
        network={"ja4": "t13d1516h2_x_y"},
    )
    names = ("manifest.json", "client/signals.jsonl", "network/signals.jsonl")
    counts = [_count(root / name) for name in (*names, "derived/network.json")]
    monkeypatch.setattr(evidence_module, "MAX_BUNDLE_ELEMENTS", sum(counts))
    assert load_bundle(root).signal_ids()
    monkeypatch.setattr(evidence_module, "MAX_BUNDLE_ELEMENTS", sum(counts) - 1)
    assert max(counts) < sum(counts) - 1 < evidence_module.MAX_JSON_ELEMENTS
    with pytest.raises(BundleFormatError, match=r"network\.json: the files of the bundle hold"):
        load_bundle(root)


def test_payload_envelopes_do_not_count_the_records_twice(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The envelopes repeat the client records. They are read first and keep only their other
    fields, so the records of a session count once against the bundle's budget."""
    records = chrome_windows_session()
    payload = dict(envelope("p1", "full", "2026-12-02T09:00:00.000Z", []), signals=records)
    root = write_bundle(tmp_path / "b", records, envelopes=[payload])
    manifest, client = _count(root / "manifest.json"), _count(root / "client" / "signals.jsonl")
    stored = _count(root / "client" / "payloads" / "p1.json")
    kept = evidence_module._value_elements({k: v for k, v in payload.items() if k != "signals"})
    assert stored > client > kept
    budget = manifest + max(stored, kept + client)
    assert budget < manifest + stored + client
    monkeypatch.setattr(evidence_module, "MAX_BUNDLE_ELEMENTS", budget)
    evidence = load_bundle(root)
    assert evidence.envelopes[0]["payloadId"] == "p1" and "signals" not in evidence.envelopes[0]
    assert len(evidence.signals) == len(records)


def test_fields_kept_from_payload_envelopes_count_against_the_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    padded = dict(SEGMENTS[0], signals=[], extra=[[] for _ in range(1000)])
    root = write_bundle(tmp_path / "b", chrome_windows_session(), envelopes=[padded])
    manifest, client = _count(root / "manifest.json"), _count(root / "client" / "signals.jsonl")
    kept = evidence_module._value_elements({k: v for k, v in padded.items() if k != "signals"})
    assert kept + client > _count(root / "client" / "payloads" / "p1.json")
    monkeypatch.setattr(evidence_module, "MAX_BUNDLE_ELEMENTS", manifest + kept + client)
    assert len(load_bundle(root).envelopes[0]["extra"]) == 1000
    monkeypatch.setattr(evidence_module, "MAX_BUNDLE_ELEMENTS", manifest + kept + client - 1)
    with pytest.raises(BundleFormatError, match=r"signals\.jsonl: the files of the bundle hold"):
        load_bundle(root)


@pytest.mark.parametrize(
    "value",
    [0, "a,b[c{", [], {}, [[]], [1, 2, 3], {"a": 1, "b": [1, {}]}, [[[]], {"x": [[], []]}]],
)
def test_the_elements_of_a_value_are_counted_as_in_its_text(value: Any) -> None:
    text = json.dumps(value).replace("a,b[c{", "")
    assert evidence_module._value_elements(value) == evidence_module._elements(text)


def test_a_directory_without_manifest_or_client_records_is_not_a_bundle(tmp_path: Path) -> None:
    tmp_path.joinpath("empty").mkdir()
    with pytest.raises(BundleFormatError, match="holds no bundle"):
        load_bundle(tmp_path / "empty")


def test_a_bundle_sealed_before_any_payload_loads_and_recomputes(tmp_path: Path) -> None:
    """Review analysis-core-2: the server seals network evidence before the first payload."""
    captured = signal("net.tcp.syn", {"ttl": 116, "mss": 1460}, ctx="server")
    root = write_bundle(tmp_path / "b", [], server=[captured], network={"ja4": "t13d1516h2_x_y"})
    _unlist(root, "client/signals.jsonl")  # the server writes no client file before a payload
    evidence = load_bundle(root)
    assert evidence.signal_ids() == ("net.tcp.syn",)
    assert evidence.manifest is not None and evidence.manifest.segments == ()
    layers = recompute(root).fingerprints["layers"]
    assert layers["networkFP"]["components"]["ja4"] == "t13d1516h2_x_y"
    assert layers["browserFP"]["value"] is None


def _unlist(root: Path, relative: str) -> None:
    """Remove a file and its manifest entry, as a producer that never wrote it."""
    (root / relative).unlink()
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    manifest["files"] = [entry for entry in manifest["files"] if entry["path"] != relative]
    (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")


def test_a_listed_file_that_is_missing_is_an_error(tmp_path: Path) -> None:
    """Review round 2, analysis-core-r2-1: a partial copy must not load as an empty bundle."""
    root = write_bundle(tmp_path / "b", chrome_windows_session(), envelopes=[SEGMENTS[0]])
    assert load_bundle(root).manifest.segments
    (root / "client" / "signals.jsonl").unlink()
    with pytest.raises(BundleFormatError, match="missing although the manifest lists it"):
        load_bundle(root)


def test_payloads_without_records_need_no_client_file(tmp_path: Path) -> None:
    """Review round 3, analysis-core-r3-1: W6 writes client/signals.jsonl only for records, so a
    bundle of heartbeat payloads has segments but neither the file nor its manifest entry."""
    root = write_bundle(tmp_path / "b", [], envelopes=[SEGMENTS[0]])
    _unlist(root, "client/signals.jsonl")
    evidence = load_bundle(root)
    assert evidence.signal_ids() == () and evidence.manifest.segments
    assert recompute(root).fingerprints["layers"]["browserFP"]["value"] is None


def envelope(payload_id: str, mode: str, started: str, skipped: list[tuple[str, str]]) -> dict:
    """A payload envelope as client/payloads/<payloadId>.json stores it (signals included)."""
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload.update(
        payloadId=payload_id,
        mode=mode,
        startedAt=started,
        skipped=[{"id": signal_id, "reason": reason} for signal_id, reason in skipped],
    )
    return payload


SEGMENTS = [
    envelope(
        "p1",
        "full",
        "2026-12-02T09:00:00.000Z",
        [("render.webgpu", "unsupported"), ("hw.geolocation", "consent"), ("env.intl", "consent")],
    ),
    envelope(
        "p2",
        "delta",
        "2026-12-02T09:20:00.000Z",
        [("render.webgpu", "plan"), ("hw.geolocation", "permission"), ("ext.adblock", "plan")],
    ),
]


def test_merge_rule_for_absence_reasons(tmp_path: Path) -> None:
    # env.intl was skipped in p1 but collected later; render.webgpu was unsupported, then left
    # out by the plan; hw.geolocation's latest reason wins; ext.adblock was only left out.
    records = [signal("env.intl", {"timeZone": "UTC"}), signal("env.hardware", {})]
    root = write_bundle(tmp_path / "b", records, envelopes=SEGMENTS)
    evidence = load_bundle(root)
    assert evidence.absent() == {
        "ext.adblock": "plan",
        "hw.geolocation": "permission",
        "render.webgpu": "unsupported",
    }
    assert evidence.skip_reason("env.intl") is None
    assert evidence.skip_reason("env.hardware") is None
    assert [skip.payload_id for skip in evidence.skips] == ["p1"] * 3 + ["p2"] * 3
    assert [e["payloadId"] for e in evidence.envelopes] == ["p1", "p2"]
    assert all("signals" not in e for e in evidence.envelopes)
    assert evidence.envelopes[1]["mode"] == "delta"


def test_merge_rule_is_shared_by_bundles_and_payloads(tmp_path: Path) -> None:
    from_payloads = evidence_from_payloads(SEGMENTS)
    from_bundle = load_bundle(
        write_bundle(
            tmp_path / "b",
            [s for e in SEGMENTS for s in e["signals"]],
            envelopes=SEGMENTS,
            session_id=SEGMENTS[0]["sid"],
        )
    )
    assert from_payloads.absent() == from_bundle.absent()
    assert from_payloads.skips == from_bundle.skips
    assert merge_skip_reasons(from_bundle.skips, from_bundle.signal_ids()) == dict(
        from_bundle.absent()
    )


def test_segments_follow_the_manifest_not_the_file_names(tmp_path: Path) -> None:
    late_first = [dict(SEGMENTS[1], payloadId="a-late"), dict(SEGMENTS[0], payloadId="z-early")]
    root = write_bundle(tmp_path / "b", [], envelopes=late_first)
    assert [e["payloadId"] for e in load_bundle(root).envelopes] == ["a-late", "z-early"]


def test_envelope_files_must_match_the_manifest(tmp_path: Path) -> None:
    root = write_bundle(tmp_path / "b", [], envelopes=SEGMENTS)
    stray = root / "client" / "payloads" / "p9.json"
    stray.write_text(json.dumps(dict(SEGMENTS[0], payloadId="p9")), encoding="utf-8")
    with pytest.raises(BundleFormatError, match="without a manifest segment"):
        load_bundle(root)
    stray.write_text(json.dumps(dict(SEGMENTS[0], payloadId="other")), encoding="utf-8")
    with pytest.raises(BundleFormatError, match="does not match the file name"):
        load_bundle(root)


def test_skipped_entries_of_unregistered_ids_give_no_absence_reason(tmp_path: Path) -> None:
    newer = dict(SEGMENTS[0], skipped=[{"id": "made.up", "reason": "consent"}])
    root = write_bundle(tmp_path / "b", [], envelopes=[newer])
    evidence = load_bundle(root)
    assert [skip.signal_id for skip in evidence.skips] == ["made.up"]
    assert evidence.absent() == {}


def test_malformed_skipped_entries_never_fail_a_bundle(tmp_path: Path) -> None:
    """Review round 2, analysis-core-4: the schema lets an empty skipped id through."""
    entries = [
        {"id": "", "reason": "plan"},
        {"id": 7, "reason": "consent"},
        {"reason": "plan"},
        {"id": "env.hardware"},
        {"id": "env.intl", "reason": ""},
        "text",
    ]
    root = write_bundle(tmp_path / "b", [], envelopes=[dict(SEGMENTS[0], skipped=entries)])
    evidence = load_bundle(root)
    assert [(s.signal_id, s.reason) for s in evidence.skips] == [("", "plan")]
    assert evidence.absent() == {}
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload["skipped"] = entries
    assert [s.signal_id for s in evidence_from_payloads([payload]).skips] == [""]
    payload["skipped"] = "not an array"
    assert evidence_from_payloads([payload]).skips == ()


def test_envelopes_do_not_change_derived_output(tmp_path: Path) -> None:
    records = chrome_windows_session()
    plain = recompute(write_bundle(tmp_path / "a", records)).files()
    with_envelopes = recompute(write_bundle(tmp_path / "b", records, envelopes=SEGMENTS)).files()
    assert plain == with_envelopes
