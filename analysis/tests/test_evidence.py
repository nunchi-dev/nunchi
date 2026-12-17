import json
import os
import re
import tracemalloc
from pathlib import Path
from typing import Any

import pytest
from synthetic import (
    NETWORK_VALUES,
    chrome_windows_session,
    css_probe,
    navigator_raw,
    page_payload,
    signal,
    write_bundle,
)

from nunchi_analysis import evidence as evidence_module
from nunchi_analysis import rules as rules_module
from nunchi_analysis.contract import ContractError
from nunchi_analysis.evidence import (
    EVIDENCE_MERGE,
    EVIDENCE_MERGE_V2,
    MAX_JSON_DEPTH,
    BundleFormatError,
    Evidence,
    evidence_from_payloads,
    load_bundle,
    merge_skip_reasons,
    merged,
    read_bundle_file,
    read_json,
)
from nunchi_analysis.normalize import normalize_evidence
from nunchi_analysis.recompute import ADAPTERS_FILE, recompute, verify
from nunchi_analysis.versioning import UnknownAlgorithmError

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
    client = signal("media.ice", {"candidates": []}, ctx="window")  # contexts: window, server
    server = signal("media.ice", {"observations": []}, ctx="server")
    payload = json.loads((EXAMPLES / "collect-payload.example.json").read_text(encoding="utf-8"))
    payload["signals"] = [client]
    evidence = evidence_from_payloads([payload], server_signals=[server])
    assert list(evidence.records("media.ice")) == ["server", "window"]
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


@pytest.mark.parametrize(
    ("name", "member", "repeat"),
    [
        ("manifest.json", '"sessionId":', '"sessionId":"s_other",'),
        ("client/signals.jsonl", '"locale":', '"locale":"de",'),
        # The same name, written with an escape.
        ("client/signals.jsonl", '"locale":', '"' + chr(92) + 'u006cocale":"de",'),
        ("client/payloads/p_one.json", '"payloadId":', '"payloadId":"p_two",'),
        ("network/signals.jsonl", '"ctx":', '"ctx":"window",'),
        ("network/dropped.json", '"dns":', '"dns":0,'),
        ("network/css-probes.jsonl", '"nonce":', '"nonce":"n_other",'),
        ("derived/network.json", '"ja4":', '"ja4":"other",'),
    ],
)
def test_a_file_that_repeats_a_member_name_is_malformed(
    tmp_path: Path, name: str, member: str, repeat: str
) -> None:
    """The canonical form never does (evidence-bundle.md), and decoders disagree on it."""
    client = [signal("env.intl", {"locale": "ko-KR"}), signal("env.hardware", {"locale": "ko-KR"})]
    root = write_bundle(
        tmp_path / "b",
        client,
        server=[signal("net.http.headers", {"headers": []}, ctx="server")],
        network=NETWORK_VALUES,
        envelopes=[page_payload("p_one", "n_one", client)],
        dropped={"dns": 1},
        css_probes=[css_probe("n_one")],
    )
    load_bundle(root)
    path = root / name
    text = re.sub('": +', '":', path.read_text(encoding="utf-8"))
    path.write_text(text, encoding="utf-8", newline=chr(10))
    load_bundle(root)  # one name in several objects is no repeat
    assert member in text
    path.write_text(text.replace(member, repeat + member, 1), encoding="utf-8", newline=chr(10))
    for read in (load_bundle, lambda bundle: recompute(bundle, suite="derive-v1")):
        with pytest.raises(BundleFormatError, match="appears twice") as raised:
            read(root)
        assert path.name in str(raised.value)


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


@pytest.mark.parametrize("stored", [b"not json", b"[]", b'"x"', b'{"suite":"x","suite":"y"}'])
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
        if stored in (b"not json", b'{"suite":"x","suite":"y"}'):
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


def test_readers_set_no_limit_of_their_own(tmp_path: Path) -> None:
    """Contract #49: readers accept every file within 64 levels and 64 MiB, and set no tighter
    limit on elements or string length. Commas and brackets inside strings counted as elements,
    so a long user agent made of them was refused (review round 5)."""
    text = '["' + ",[{" * (6 * 2**20) + '"]'  # 18 MiB, 18.9 M commas and brackets
    assert read_json(text) == [",[{" * (6 * 2**20)]
    agent = "," * (17 * 2**20)
    root = write_bundle(tmp_path / "b", [signal("env.navigator", {"userAgent": agent})])
    assert load_bundle(root).raw("env.navigator") == {"userAgent": agent}


def test_a_file_of_more_elements_than_a_reader_once_allowed_loads(tmp_path: Path) -> None:
    """Review analysis-rules-verdicts-r5-1: readers refused a file of more than 2**24 elements,
    though the bundle contract bounds only levels and bytes. A session whose bodies ingest counted
    up to 32 MiB stored a client/signals.jsonl of about 22 M elements, and lost every rule."""
    count = 2**24 + 1
    root = write_bundle(tmp_path / "b", [signal("env.navigator", {"x": [0] * count})])
    assert (
        root / "client" / "signals.jsonl"
    ).stat().st_size < evidence_module.MAX_BUNDLE_FILE_BYTES
    assert len(load_bundle(root).raw("env.navigator")["x"]) == count


def test_payload_envelopes_are_not_limited_together(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each envelope is a bundle file within the limits; together they may hold more."""
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})], envelopes=SEGMENTS)
    sizes = [path.stat().st_size for path in (root / "client" / "payloads").glob("*.json")]
    largest = max(*sizes, *(p.stat().st_size for p in root.rglob("*") if p.is_file()))
    monkeypatch.setattr(evidence_module, "MAX_BUNDLE_FILE_BYTES", largest)  # each file fits
    assert sum(sizes) > largest
    envelopes = load_bundle(root).envelopes
    assert len(envelopes) == len(SEGMENTS) > 1
    assert all("signals" not in envelope for envelope in envelopes)


def test_dropped_observation_counts_are_read(tmp_path: Path) -> None:
    """network/dropped.json (#46): how many probe observations of each kind the session's
    budgets refused; absent when they refused none."""
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})], dropped={"dns": 3, "stun": 1})
    assert load_bundle(root).dropped == {"dns": 3, "stun": 1}
    plain = write_bundle(tmp_path / "plain", [signal("env.intl", {})])
    assert load_bundle(plain).dropped == {}


@pytest.mark.parametrize(
    "document",
    [
        b"",
        b"[]",
        b"{}",
        b'{"observations": 3}',
        b'{"observations": {"dns": -1}}',
        b'{"observations": {"dns": true}}',
        b'{"observations": {"dns": "3"}}',
    ],
)
def test_a_malformed_dropped_file_is_refused(tmp_path: Path, document: bytes) -> None:
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})], dropped={"dns": 1})
    (root / "network" / "dropped.json").write_bytes(document)
    with pytest.raises(BundleFormatError):
        load_bundle(root)


def test_a_bundle_tells_the_page_behind_each_record_and_css_load(tmp_path: Path) -> None:
    """The latest record of a signal is the last payload's that holds one, whatever later
    payloads leave out. A CSS probe load is a page's by its nonce."""
    media = signal("css.media-queries", {"matches": {}})
    shared = signal(
        "engine.context-consistency",
        {"globalScope": "[object SharedWorkerGlobalScope]"},
        ctx="worker",
    )
    payloads = [
        page_payload("p1", "n_first", [media, signal("env.intl", {})]),
        page_payload("p2", "n_second", [media, shared]),
        page_payload("p3", "n_third", [signal("env.intl", {})]),
    ]
    probes = [
        css_probe("n_first"),
        css_probe("n_first", 22),
        css_probe("n_second", type="stylesheet", bit=None),
        {"kind": "css-probes", "data": css_probe("n_third")["data"]},  # no nonce
    ]
    records = [record for payload in payloads for record in payload["signals"]]
    root = write_bundle(tmp_path / "b", records, envelopes=payloads, css_probes=probes)
    evidence = load_bundle(root)
    assert evidence.record_nonces == {
        ("css.media-queries", "window"): "n_second",
        ("engine.context-consistency", "sharedworker"): "n_second",
        ("env.intl", "window"): "n_third",
    }
    assert evidence.css_hits == {"n_first": {("nunchi-css", 1, 0), ("nunchi-css", 1, 22)}}
    # Without one segment's envelope, no record's page is certain.
    (root / "client" / "payloads" / "p3.json").unlink()
    assert load_bundle(root).record_nonces == {}


def test_a_broken_css_probe_line_is_refused(tmp_path: Path) -> None:
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})], css_probes=[css_probe("n")])
    path = root / "network" / "css-probes.jsonl"
    path.write_bytes(path.read_bytes() + b"{")
    with pytest.raises(BundleFormatError, match=r"css-probes\.jsonl:2"):
        load_bundle(root)


def test_payloads_in_memory_tell_the_page_behind_each_record() -> None:
    payloads = [page_payload("p1", "n_first", []), page_payload("p2", "n_second", [])]
    record = signal("env.intl", {"timeZone": "UTC"})
    payloads[0]["signals"] = payloads[1]["signals"] = [record]
    assert evidence_from_payloads(payloads).record_nonces == {("env.intl", "window"): "n_second"}


def test_a_server_record_kept_as_a_digest_is_no_observation_by_merge_v2(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A connection's fields too large for a record are replaced by {connId, $digest, bytes}
    (#46): nothing of the signal was observed. evidence-merge-v1 and derive-v1 are frozen on main
    without that rule, and evidence-merge-v2 has it, which derive-v2 and rules-v1 pin."""
    cut = signal(
        "net.http.headers",
        {"connId": "c1", "$digest": "0" * 64, "bytes": 20000, "connections": [{"connId": "c1"}]},
        ctx="server",
    )
    own = signal("env.intl", {"$digest": "0" * 64, "bytes": 1})  # a client's own member
    evidence = load_bundle(write_bundle(tmp_path / "b", [own], server=[cut]))
    both = ("env.intl", "net.http.headers")
    assert evidence.signal_ids() == both and merged(evidence, EVIDENCE_MERGE) is evidence
    v1 = recompute(evidence, suite="derive-v1")
    assert tuple(v1.fingerprints["signals"]) == both
    assert "hash" in v1.fingerprints["signals"]["net.http.headers"]["server"]
    assert "evidenceMerge" not in v1.algorithms()
    assert tuple(normalize_evidence(evidence, suite="derive-v1").signals) == both

    later = merged(evidence, EVIDENCE_MERGE_V2)
    assert later.signal_ids() == ("env.intl",) and later.absent() == {}
    assert [record.id for record in later.set_aside] == ["net.http.headers"]
    assert merged(later, EVIDENCE_MERGE_V2) is later
    v2 = recompute(evidence, suite="derive-v2")
    assert tuple(v2.fingerprints["signals"]) == ("env.intl",)
    assert v2.algorithms()["evidenceMerge"] == EVIDENCE_MERGE_V2
    assert v2.anomalies is not None and v2.adapters is not None
    for document in (v2.fingerprints, v2.anomalies):
        assert document["algorithms"]["evidenceMerge"] == EVIDENCE_MERGE_V2
    # The adapter ids are frozen by evidence-merge-v1: a field of the record is missing.
    assert "evidenceMerge" not in v2.adapters["algorithms"]
    gaps = [gap for entry in v2.adapters["adapters"] for gap in entry["missing"]]
    headers = {gap["detail"] for gap in gaps if gap["signal"] == "net.http.headers"}
    assert headers == {"field-missing"}
    assert tuple(normalize_evidence(evidence, suite="derive-v2").signals) == ("env.intl",)
    read: list[Evidence] = []
    original = rules_module.RuleContext
    monkeypatch.setattr(
        rules_module, "RuleContext", lambda e, reference: read.append(e) or original(e, reference)
    )
    rules_module.evaluate(evidence)
    assert [e.signal_ids() for e in read] == [("env.intl",)]
    with pytest.raises(UnknownAlgorithmError):
        merged(evidence, "evidence-merge-v3")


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
        {"id": "env.intl", "reason": "plan", "ctx": None},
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


def test_envelopes_change_the_adapters_document_only(tmp_path: Path) -> None:
    records = chrome_windows_session()
    plain = recompute(write_bundle(tmp_path / "a", records)).files()
    with_envelopes = recompute(write_bundle(tmp_path / "b", records, envelopes=SEGMENTS)).files()
    # Only the adapters say why an input is absent.
    assert plain.pop(ADAPTERS_FILE) != with_envelopes.pop(ADAPTERS_FILE)
    assert plain == with_envelopes
