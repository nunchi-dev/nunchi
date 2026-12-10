"""The visitor report's adapters[] section, bundle loading and segment merging."""

from __future__ import annotations

import dataclasses
import hashlib
import json
import shutil
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

import pytest

from nunchi_analysis import evidence as w5
from nunchi_analysis.adapters import evidence as adapter_evidence
from nunchi_analysis.adapters.__main__ import main
from nunchi_analysis.adapters.base import DETAIL_MAX, TEXT_MAX
from nunchi_analysis.adapters.evidence import RawEvidence, Reader
from nunchi_analysis.adapters.fingerprintjs import FingerprintJS
from nunchi_analysis.adapters.normalize import canonical_bytes
from nunchi_analysis.adapters.registry import ADAPTERS
from nunchi_analysis.adapters.report import (
    INLINE_LIMIT,
    adapters_document,
    adapters_file,
    adapters_report,
    report_entry,
    report_reason,
)
from nunchi_analysis.adapters.thumbmark import ThumbmarkJS
from nunchi_analysis.contract import REGISTRY_VERSION, ContractError, SignalResult
from nunchi_analysis.evidence import (
    MAX_BUNDLE_FILE_BYTES,
    MAX_JSON_DEPTH,
    PLAN_REASON,
    BundleFormatError,
    Skip,
    merge_skip_reasons,
    read_json,
)
from nunchi_analysis.recompute import recompute, verify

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
        ("not-computed", "unavailable"),
        ("not-issued", "unavailable"),
        ("skipped:plan", "unavailable"),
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


def _manifest(segments: list[str]) -> dict[str, Any]:
    return {
        "bundleVersion": 1,
        "sessionId": "s-adapters-test",
        "createdAt": "2026-12-02T00:00:00Z",
        "consentLevel": "T1",
        "registryVersion": REGISTRY_VERSION,
        "origin": "synthetic",
        "collectors": [],
        "files": [],
        "merkleRoot": "0" * 64,
        "segments": [
            {
                "payloadId": payload_id,
                "mode": "full" if index == 0 else "delta",
                "receivedAt": f"2026-12-02T00:00:0{index}Z",
            }
            for index, payload_id in enumerate(segments)
        ],
    }


def _write_bundle(
    target: Path,
    signals: list[dict[str, Any]],
    envelopes: list[dict[str, Any]],
    manifest: list[str] | None = None,
) -> None:
    """A bundle directory: ``client/signals.jsonl``, one envelope per segment and, when
    ``manifest`` lists the segment order, ``manifest.json``."""
    client = target / "client"
    (client / "payloads").mkdir(parents=True)
    lines = [json.dumps(signal) for signal in signals]
    (client / "signals.jsonl").write_text("".join(s + "\n" for s in lines), encoding="utf-8")
    for envelope in envelopes:
        path = client / "payloads" / f"{envelope['payloadId']}.json"
        path.write_text(json.dumps(envelope), encoding="utf-8")
    if manifest is not None:
        (target / "manifest.json").write_text(json.dumps(_manifest(manifest)), encoding="utf-8")


def _golden_payload(engine: str, skip: Mapping[str, str] | None = None) -> dict[str, Any]:
    """A golden payload; ``skip`` turns records into the skips the envelope lists."""
    payload = json.loads((GOLDEN / engine / "payload.json").read_text(encoding="utf-8"))
    skip = skip or {}
    return {
        **payload,
        "signals": [signal for signal in payload["signals"] if signal["id"] not in skip],
        "skipped": payload["skipped"] + [{"id": k, "reason": v} for k, v in skip.items()],
    }


def _bundle_from_golden(engine: str, target: Path, skip: Mapping[str, str] | None = None) -> None:
    source = GOLDEN / engine
    payload = _golden_payload(engine, skip)
    envelope = {**payload, "payloadId": f"p-{engine}"}  # golden blobs carry no inline data
    _write_bundle(target, payload["signals"], [envelope], manifest=[envelope["payloadId"]])
    (target / "client" / "blobs").mkdir()
    for blob in (source / "blobs").iterdir():
        shutil.copy(blob, target / "client" / "blobs" / blob.name)
    (target / "derived").mkdir()
    (target / "derived" / "network.json").write_text(json.dumps(NETWORK), encoding="utf-8")


@pytest.mark.parametrize(
    ("engine", "skip"),
    [
        ("chromium", {}),
        ("firefox", {}),
        ("webkit", {}),
        ("firefox", {"render.webgl-image": "unsupported"}),
    ],
    ids=["chromium", "firefox", "webkit", "firefox-skip"],
)
def test_bundles_load_like_payloads(engine: str, skip: dict[str, str], tmp_path: Path) -> None:
    _bundle_from_golden(engine, tmp_path, skip)
    evidence = RawEvidence.from_bundle(tmp_path)
    direct = RawEvidence.from_directory(GOLDEN / engine).replace(skip=skip)
    assert evidence.signals == direct.signals
    assert evidence.blobs == direct.blobs
    assert evidence.page == direct.page
    # A skip reason comes from the envelope. Firefox in the container has no WebGL context: the
    # vector records W2's no-context record, and the collector used to write an "unsupported"
    # skip, the SDK's record of a browser without the interface; the exact adapters reproduce
    # the libraries' "unsupported" branch from either.
    assert evidence.skipped == direct.skipped == skip
    expected = json.loads((GOLDEN / engine / "expected.json").read_text(encoding="utf-8"))
    entries = {e["id"]: e for e in adapters_report(evidence)}
    assert entries["fingerprintjs-v1"]["value"] == expected["fingerprintjs"]["visitorId"]
    assert entries["thumbmarkjs-v1"]["value"] == expected["thumbmarkjs"]["thumbmark"]
    assert entries["clientjs-v1"]["value"] == str(expected["clientjs"]["fingerprint"])
    assert entries["ja4-v1"]["value"] == NETWORK["values"]["ja4"]


def test_the_sealed_document_holds_client_and_model_entries(
    tmp_path: Path, capsysbinary: pytest.CaptureFixture[bytes]
) -> None:
    _bundle_from_golden("webkit", tmp_path)
    evidence = RawEvidence.from_bundle(tmp_path)
    assert evidence.session_id == "s-adapters-test"  # the manifest's sessionId
    document = adapters_document(evidence, suite="derive-v1")
    assert set(document) == {"adapters", "algorithms", "derivedVersion", "sessionId", "suite"}
    assert (document["derivedVersion"], document["sessionId"]) == (1, "s-adapters-test")
    report = adapters_report(evidence)
    assert document["adapters"] == [e for e in report if e["layer"] != "network"]
    ids = [entry["id"] for entry in document["adapters"]]
    assert "ja4-v1" not in ids and ids[:3] == ["fingerprintjs-v1", "thumbmarkjs-v1", "clientjs-v1"]
    assert document["algorithms"] == {
        "akamaiBotManagerModel": "akamai-bot-manager-model-v1",
        "canonical": "canonical-json-v1",
        "clientjs": "clientjs-v1",
        "fingerprintProMatching": "fingerprint-pro-matching-v1",
        "fingerprintProModel": "fingerprint-pro-model-v1",
        "fingerprintjs": "fingerprintjs-v1",
        "humanSecurityModel": "human-security-model-v1",
        "siftScienceModel": "sift-science-model-v1",
        "signifydModel": "signifyd-model-v1",
        "thumbmarkjs": "thumbmarkjs-v1",
    }
    data = adapters_file(evidence, suite="derive-v1")
    assert data == canonical_bytes(document) + b"\n"
    assert json.loads(data) == document
    assert main(["derived", str(tmp_path), "--suite", "derive-v1"]) == 0
    assert capsysbinary.readouterr().out == data
    golden = RawEvidence.from_directory(GOLDEN / "webkit")  # payloads without a sid
    with pytest.raises(ValueError, match="sessionId"):
        adapters_document(golden, suite="derive-v1")
    assert adapters_document(golden, suite="derive-v1", session_id="s_x")["sessionId"] == "s_x"


SEALED = {  # SHA-256 of derived/adapters.json under derive-v2, frozen once on main
    "chromium": "8153386ff45814f2fe40cc8543ade442a29d78eb3974f2ef3acc3b164f9b4a23",
    "firefox": "2cb8b55ffe579b53266192f89459f3354eabab6a139fa9b44a3aa7197331dec8",
    "webkit": "c0a0ed1371dcc43d3343362a6769be19a56e6c0dabc545ea865b613be4700d53",
}


@pytest.mark.parametrize("engine", sorted(SEALED))
def test_recompute_seals_the_adapters_document(engine: str, tmp_path: Path) -> None:
    _bundle_from_golden(engine, tmp_path)
    raw = RawEvidence.from_bundle(tmp_path)
    derived = recompute(tmp_path, suite="derive-v2")
    sealed = derived.files()["derived/adapters.json"]
    assert sealed == adapters_file(raw, suite="derive-v2")
    assert hashlib.sha256(sealed).hexdigest() == SEALED[engine]
    assert derived.adapters is not None
    values = {entry["id"]: entry["value"] for entry in derived.adapters["adapters"]}
    expected = json.loads((GOLDEN / engine / "expected.json").read_text(encoding="utf-8"))
    assert values["fingerprintjs-v1"] == expected["fingerprintjs"]["visitorId"]
    assert values["thumbmarkjs-v1"] == expected["thumbmarkjs"]["thumbmark"]
    # An Evidence in memory keeps no blob bytes: they come separately.
    session = w5.load_bundle(tmp_path)
    assert recompute(session, suite="derive-v2", blobs=raw.blobs).files() == derived.files()
    bare = recompute(session, suite="derive-v2").adapters
    assert bare is not None
    details = {gap["detail"] for entry in bare["adapters"] for gap in entry["missing"]}
    assert "blob-missing" in details
    with pytest.raises(ValueError, match="in-memory"):
        recompute(tmp_path, suite="derive-v2", blobs=raw.blobs)


def test_verify_checks_the_adapters_document_by_the_suite_it_was_sealed_under(
    tmp_path: Path,
) -> None:
    _bundle_from_golden("chromium", tmp_path)
    for name, data in recompute(tmp_path, suite="derive-v2").files().items():
        (tmp_path / name).write_bytes(data)
    assert verify(tmp_path) == []
    sealed = json.loads((tmp_path / "derived" / "adapters.json").read_text(encoding="utf-8"))
    sealed["adapters"][0]["value"] = "0" * 32
    (tmp_path / "derived" / "adapters.json").write_bytes(canonical_bytes(sealed) + b"\n")
    assert [(m.file, m.pointer) for m in verify(tmp_path)] == [
        ("derived/adapters.json", "/adapters/0/value")
    ]
    (tmp_path / "derived" / "adapters.json").unlink()
    assert [(m.file, m.pointer) for m in verify(tmp_path)] == [("derived/adapters.json", "")]


@pytest.mark.parametrize("error", [RecursionError, OverflowError])
def test_an_exhausted_adapter_costs_the_session_no_other_document(
    error: type[Exception], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A backstop (r15-1): no value is known to get this far.
    _bundle_from_golden("chromium", tmp_path)
    before = recompute(tmp_path, suite="derive-v2")

    def exhaust(*_: Any) -> Any:
        raise error

    monkeypatch.setattr(FingerprintJS, "compute", exhaust)
    after = recompute(tmp_path, suite="derive-v2")
    assert before.adapters is not None and after.adapters is not None
    assert after.fingerprints == before.fingerprints and after.anomalies == before.anomalies
    failed, *others = after.adapters["adapters"]
    assert others == before.adapters["adapters"][1:]
    assert (failed["id"], failed["value"], failed["components"]) == ("fingerprintjs-v1", None, {})
    assert failed["missing"] == [
        {"signal": requirement.signal, "reason": "error", "detail": "malformed"}
        for requirement in FingerprintJS.requires
    ]


def test_a_lack_of_memory_ends_the_analysis(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # It says nothing about the bundle: sealed as a gap, it would make verify() fail elsewhere.
    _bundle_from_golden("chromium", tmp_path)

    def exhaust(*_: Any) -> Any:
        raise MemoryError

    monkeypatch.setattr(FingerprintJS, "compute", exhaust)
    with pytest.raises(MemoryError):
        recompute(tmp_path, suite="derive-v2")


@pytest.mark.parametrize("value", ["12", "nan", "1_0", f"1{chr(0x663)}", True, None, [1], {}])
def test_a_sum_of_samples_is_a_number(value: Any) -> None:
    # r15-3: float() reads a text by the Unicode version of the Python that runs it.
    evidence = RawEvidence.from_directory(GOLDEN / "chromium")
    compressor = {**evidence.signals["audio.offline.compressor"].raw, "pcmSha256": None}
    variants = evidence.signals["audio.offline.variants"].raw["variants"]
    changed = evidence.replace(
        raw={
            "audio.offline.compressor": {**compressor, "sumAbs": value},
            "audio.offline.variants": {
                "variants": [{**entry, "pcmSha256": None, "sumAbs": value} for entry in variants]
            },
        }
    )
    for adapter, signal, field in (
        (FingerprintJS(), "audio.offline.compressor", "sumAbs"),
        (ThumbmarkJS(), "audio.offline.variants", "variants[thumbmark]"),
    ):
        gaps = {(m.signal, m.reason, m.field) for m in adapter.compute(changed).missing}
        assert gaps == {(signal, "malformed", field)}, adapter.id


@pytest.mark.parametrize("value", ["9", [9], True, None])
def test_thumbmarkjs_compares_the_sides_of_a_screen_as_numbers(value: Any) -> None:
    evidence = RawEvidence.from_directory(GOLDEN / "chromium")
    raws = {name: evidence.signals[name].raw for name in ("env.navigator", "env.hardware")}
    phone = evidence.replace(
        raw={
            "env.navigator": {**raws["env.navigator"], "userAgent": "Mobile"},
            "env.hardware": {**raws["env.hardware"], "maxTouchPoints": 5},
        }
    )
    screen = {**evidence.signals["env.screen"].raw, "width": 10, "height": 9}
    result = ThumbmarkJS().compute(phone.replace(raw={"env.screen": screen}))
    assert result.components["screen"]["resolution"] == "10x9"
    sides = {**screen, "width": "10" if value == "9" else value, "height": value}
    result = ThumbmarkJS().compute(phone.replace(raw={"env.screen": sides}))
    assert {(m.signal, m.reason, m.field) for m in result.missing} == {
        ("env.screen", "malformed", "width,height")
    }


def test_derive_v1_neither_writes_the_adapters_document_nor_reads_the_blobs(
    tmp_path: Path,
) -> None:
    # derive-v1 is frozen without adapters: a bundle sealed under it still verifies, whatever
    # its blobs hold.
    _bundle_from_golden("chromium", tmp_path)
    derived = recompute(tmp_path, suite="derive-v1")
    assert set(derived.documents) == {"derived/fingerprints.json"} and derived.adapters is None
    for name, data in derived.files().items():
        (tmp_path / name).write_bytes(data)
    asked = _blob_path(tmp_path, "render.canvas2d", "fpjs-text")
    asked.write_bytes(b"not its content")
    assert verify(tmp_path) == []
    with pytest.raises(BundleFormatError, match="content hash"):
        recompute(tmp_path, suite="derive-v2")


def _blob_path(bundle: Path, signal: str, variant: str) -> Path:
    """The file of the image a record of the bundle names."""
    variants = RawEvidence.from_bundle(bundle).signals[signal].raw["variants"]
    (digest,) = {entry["pngSha256"] for entry in variants if entry["name"] == variant}
    (path,) = (bundle / "client" / "blobs").glob(f"{digest}.*")
    return path


def test_only_the_blobs_an_adapter_asks_for_are_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A session may hold a GiB of blobs (r13-2).
    _bundle_from_golden("chromium", tmp_path)
    blobs = tmp_path / "client" / "blobs"
    named = {path.name for path in blobs.iterdir()}
    sealed = recompute(tmp_path, suite="derive-v2").files()
    for index in range(3):
        data = bytes([index])
        (blobs / f"{hashlib.sha256(data).hexdigest()}.bin").write_bytes(data)
    (blobs / f"{'0' * 64}.png").write_bytes(b"not its content")
    read: list[str] = []
    original = adapter_evidence.read_bundle_file

    def tracked(root: Path, path: Path) -> bytes | None:
        read.append(path.name)
        return original(root, path)

    monkeypatch.setattr(adapter_evidence, "read_bundle_file", tracked)
    assert recompute(tmp_path, suite="derive-v2").files() == sealed
    assert read and set(read) <= named


def test_a_blob_the_manifest_lists_must_be_there(tmp_path: Path) -> None:
    # A copy without client/blobs used to be recomputed into null identifiers (r13-5).
    _bundle_from_golden("chromium", tmp_path)
    path = _blob_path(tmp_path, "render.canvas2d", "fpjs-text")
    data = path.read_bytes()
    manifest = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    entry = {
        "path": f"client/blobs/{path.name}",
        "sha256": hashlib.sha256(data).hexdigest(),
        "mediaType": "image/png",
        "bytes": len(data),
        "role": "client-raw",
    }
    path.unlink()
    unlisted = recompute(tmp_path, suite="derive-v2").adapters  # the server never received it
    assert unlisted is not None and unlisted["adapters"][0]["value"] is None
    manifest["files"] = [entry]
    (tmp_path / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    for read in (RawEvidence.from_bundle, lambda root: recompute(root, suite="derive-v2")):
        with pytest.raises(BundleFormatError, match="missing although the manifest lists it"):
            read(tmp_path)
    recompute(tmp_path, suite="derive-v1")  # reads no blob


LONE_SURROGATE = {"$js": "string", "v": [0xD800]}  # how the SDK sends a lone surrogate
ESCAPED = chr(92) + "ud800"  # the JSON.stringify escape, as six characters


def _edit_record_lines(bundle: Path, edit: Callable[[dict[str, Any]], None]) -> None:
    path = bundle / "client" / "signals.jsonl"
    records = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    for record in records:
        edit(record)
    path.write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")


def _edit_records(bundle: Path, edit: Any) -> None:
    _edit_record_lines(bundle, lambda record: edit(record["id"], record["raw"]))


def test_client_text_with_a_lone_surrogate_keeps_the_document_sealable(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    def edit(signal_id: str, raw: Any) -> None:
        if signal_id == "render.canvas2d":  # a blob reference: no SHA-256, so its field is named
            for variant in raw["variants"]:
                if variant["name"] == "thumbmark":
                    variant["rgbaSha256"] = LONE_SURROGATE
        if signal_id == "render.webgl-params":  # a WebGL extension name
            raw["extensions"].append(LONE_SURROGATE)

    _bundle_from_golden("chromium", tmp_path)
    _edit_records(tmp_path, edit)
    evidence = RawEvidence.from_bundle(tmp_path)
    document = json.loads(adapters_file(evidence, suite="derive-v1"))
    entries = {entry["id"]: entry for entry in document["adapters"]}
    assert entries["thumbmarkjs-v1"]["value"] is None
    assert entries["thumbmarkjs-v1"]["missing"] == [
        {
            "signal": "render.canvas2d",
            "reason": "error",
            "detail": "malformed",
            "field": "variants[thumbmark#0].rgbaSha256",
            "component": "canvas",
        }
    ]
    assert entries["fingerprintjs-v1"]["missing"] == [
        {
            "signal": "render.webgl-params",
            "reason": "error",
            "detail": "field-missing",
            "field": "extensionConstants." + ESCAPED,
            "component": "webGlExtensions",
        }
    ]
    assert entries["clientjs-v1"]["missing"] == []  # the other entries are kept
    for command in ("report", "compute"):
        assert main([command, str(tmp_path)]) == 0
        printed = capsys.readouterr().out
        assert ESCAPED in printed
        printed.encode("utf-8")  # no lone surrogate reaches a UTF-8 terminal or file


VISITOR_REPORT = Path(__file__).parents[3] / "schemas" / "visitor-report.schema.json"


def test_gap_text_the_client_names_fits_the_report_schema(tmp_path: Path) -> None:
    # adapters-w9-6: an error name and a raw version are client text of any length, and a blob
    # reference of any text named its gap, so a crafted payload could write a detail longer than
    # the schema allows or an empty field. A WebGL extension name of any length named its gap too.
    # Every gap fits adapterGap, and a longer string is cut as evidence-bundle.md says: to the
    # limit, the last character U+2026.
    schema = json.loads(VISITOR_REPORT.read_text(encoding="utf-8"))
    bounds = schema["$defs"]["adapterGap"]["properties"]
    assert bounds["detail"]["maxLength"] == DETAIL_MAX
    name, version, extension = "E" * 300, 10**250, "e" * 6000

    def edit(record: dict[str, Any]) -> None:
        if record["id"] == "engine.math":  # a collector that threw
            record.update(ok=False, err={"name": name, "message": "m"}, raw=None)
        if record["id"] == "env.screen":  # a version no adapter reads
            record["v"] = version
        if record["id"] == "render.canvas2d":
            for variant in record["raw"]["variants"]:
                if variant["name"] == "clientjs":  # a drawing that threw
                    variant.update(pngSha256=None, error={"name": name, "message": "m"})
                if variant["name"] == "thumbmark":  # a reference that is no SHA-256
                    variant["rgbaSha256"] = ""
        if record["id"] == "render.webgl-params":  # an extension FingerprintJS has no constants of
            record["raw"]["extensions"].append(extension)

    _bundle_from_golden("chromium", tmp_path)
    _edit_record_lines(tmp_path, edit)
    document = json.loads(adapters_file(RawEvidence.from_bundle(tmp_path), suite="derive-v1"))
    gaps = [gap for entry in document["adapters"] for gap in entry["missing"]]
    for gap in gaps:
        assert bounds["detail"]["minLength"] <= len(gap["detail"]) <= DETAIL_MAX, gap
        assert bounds["field"]["minLength"] <= len(gap.get("field", "-")) <= TEXT_MAX, gap
    ellipsis = chr(0x2026)
    failed = "failed:" + name[: DETAIL_MAX - len("failed:") - 1] + ellipsis
    unread = "raw-version:" + str(version)[: DETAIL_MAX - len("raw-version:") - 1] + ellipsis
    constants = "extensionConstants." + extension[: TEXT_MAX - len("extensionConstants.") - 1]
    named = {(gap["signal"], gap["reason"], gap["detail"], gap.get("field")) for gap in gaps}
    assert ("engine.math", "error", failed, None) in named
    assert ("env.screen", "unavailable", unread, None) in named
    assert ("render.canvas2d", "error", failed, "variants[clientjs]") in named
    assert ("render.canvas2d", "error", "malformed", "variants[thumbmark#0].rgbaSha256") in named
    assert ("render.webgl-params", "error", "field-missing", constants + ellipsis) in named
    assert len(failed) == len(unread) == DETAIL_MAX
    assert len(constants + ellipsis) == TEXT_MAX


def test_records_keep_every_context() -> None:
    audit = "storage.persistence-audit"
    window = {"id": audit, "v": 1, "ctx": "window", "ok": True, "err": None, "ms": 1, "raw": {}}
    server = dict(window, ctx="server", raw={"firstPartyId": "v_1"})
    evidence = RawEvidence.from_payloads(
        [{"sid": "s_1", "signals": [window]}], server_signals=[server]
    )
    assert evidence.session_id == "s_1"
    # Rule 3: a signal the server captures takes its server record first.
    assert evidence.signals[audit].ctx == "server"
    assert [record.ctx for record in evidence.records(audit)] == ["server", "window"]
    assert evidence.replace(drop=[audit]).records(audit) == ()
    with pytest.raises(ContractError, match="several sessions"):
        RawEvidence.from_payloads([{"sid": "s_1"}, {"sid": "s_2"}])


def test_shared_worker_records_are_filed_apart() -> None:
    consistency = "engine.context-consistency"
    dedicated = {**_navigator("d", ctx="worker"), "id": consistency}
    dedicated["raw"] = {"globalScope": "DedicatedWorkerGlobalScope"}
    shared = dict(dedicated, raw={"globalScope": "SharedWorkerGlobalScope"})
    evidence = RawEvidence.from_payloads([{"signals": [shared, dedicated]}])
    assert list(evidence.contexts[consistency]) == ["worker", "sharedworker"]
    assert evidence.signals[consistency].raw == {"globalScope": "DedicatedWorkerGlobalScope"}


def test_from_evidence_reads_w5_style_evidence() -> None:
    # W5's in-memory Evidence: records, merged absence reasons, envelopes, network values. The
    # Firefox vector's WebGL image becomes a skip, which W5 reports through absent().
    skip = {"render.webgl-image": "unsupported"}
    payload = _golden_payload("firefox", skip)
    direct = RawEvidence.from_directory(GOLDEN / "firefox").replace(skip=skip)
    loaded = w5.Evidence(
        session_id="s_w5",
        signals=tuple(SignalResult.from_dict(s) for s in payload["signals"]),
        network={"ja4": "t13d_x"},
        skips=tuple(w5.skips_from_envelope(payload)),
        envelopes=(payload,),
    )
    evidence = RawEvidence.from_evidence(loaded, blobs=direct.blobs)
    assert (evidence.signals, evidence.skipped, evidence.page) == (
        direct.signals,
        direct.skipped,
        direct.page,
    )
    assert (evidence.session_id, evidence.network) == ("s_w5", {"values": {"ja4": "t13d_x"}})
    expected = json.loads((GOLDEN / "firefox" / "expected.json").read_text(encoding="utf-8"))
    entries = {e["id"]: e for e in adapters_report(evidence)}
    assert entries["thumbmarkjs-v1"]["value"] == expected["thumbmarkjs"]["thumbmark"]
    assert not any(e["layer"] == "network" for e in entries.values())
    no_blobs = adapters_report(RawEvidence.from_evidence(loaded))[0]
    assert no_blobs["value"] is None
    assert {m["detail"] for m in no_blobs["missing"]} == {"blob-missing"}


@pytest.mark.parametrize(
    "skipped",
    [
        [],
        [{"id": "", "reason": "consent"}],
        [{"id": 5, "reason": "consent"}, {"id": "env.uach"}, {"id": "env.uach", "reason": ""}],
        ["env.uach", None],
        "consent",
        None,
    ],
    ids=["none", "empty-id", "bad-members", "not-objects", "string", "null"],
)
def test_from_evidence_matches_w5_load_bundle(skipped: Any, tmp_path: Path) -> None:
    # adapters-r6-1: the adapters kept a copy of W5's loader from before its fixes, in which a
    # malformed skip made the session unreadable. W5's rule 4: a skip never does.
    _bundle_from_golden("firefox", tmp_path)
    envelope = tmp_path / "client" / "payloads" / "p-firefox.json"
    data = json.loads(envelope.read_text(encoding="utf-8"))
    envelope.write_text(json.dumps({**data, "skipped": skipped}), encoding="utf-8")
    bundle = RawEvidence.from_bundle(tmp_path)
    loaded = w5.load_bundle(tmp_path)
    evidence = RawEvidence.from_evidence(loaded, blobs=bundle.blobs)
    for name in ("signals", "contexts", "skipped", "page", "session_id"):
        assert getattr(evidence, name) == getattr(bundle, name), name
    assert set(bundle.signals) == set(loaded.signal_ids())
    assert bundle.skipped == dict(loaded.absent()) == {}
    assert adapters_document(evidence, suite="derive-v1") == adapters_document(
        bundle, suite="derive-v1"
    )
    payloads = RawEvidence.from_payloads([{**data, "skipped": skipped}], bundle.blobs)
    assert (payloads.signals, payloads.skipped) == (bundle.signals, bundle.skipped)


@pytest.mark.parametrize("name", ["client/signals.jsonl", "derived/network.json"])
def test_a_listed_file_that_is_missing_makes_the_bundle_unreadable(
    name: str, tmp_path: Path
) -> None:
    # It used to load as a session that collected nothing.
    _bundle_from_golden("chromium", tmp_path)
    manifest_path, path = tmp_path / "manifest.json", tmp_path / name
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    content = path.read_bytes()
    digest = hashlib.sha256(content).hexdigest()
    role = "raw" if name.startswith("client/") else "derived"
    manifest["files"] = [
        {"path": name, "sha256": digest, "bytes": len(content), "mediaType": "x/y", "role": role}
    ]
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    RawEvidence.from_bundle(tmp_path)
    path.unlink()
    with pytest.raises(BundleFormatError, match="missing although the manifest lists it"):
        RawEvidence.from_bundle(tmp_path)


def test_a_bundle_blob_that_is_no_file_of_the_bundle_is_refused(tmp_path: Path) -> None:
    bundle = tmp_path / "bundle"
    _bundle_from_golden("chromium", bundle)
    outside = tmp_path / "outside"
    outside.write_bytes(b"x")
    link = bundle / "client" / "blobs" / (hashlib.sha256(b"x").hexdigest() + ".bin")
    try:
        link.symlink_to(outside)
    except OSError:  # Windows without the privilege: a directory is no regular file either
        link.mkdir()
    blobs = RawEvidence.from_bundle(bundle).blobs  # read when an adapter asks for it
    with pytest.raises(BundleFormatError, match=r"outside the bundle|not a regular file"):
        blobs.get(link.stem)


def test_network_algorithms_must_be_an_object(tmp_path: Path) -> None:
    _bundle_from_golden("chromium", tmp_path)
    document = json.dumps({**NETWORK, "algorithms": []})
    (tmp_path / "derived" / "network.json").write_text(document, encoding="utf-8")
    with pytest.raises(BundleFormatError, match="'algorithms' must be an object"):
        RawEvidence.from_bundle(tmp_path)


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


def _skips(*pairs: tuple[str, str]) -> list[Skip]:
    return [Skip(signal_id=signal_id, reason=reason) for signal_id, reason in pairs]


def test_skip_reasons_follow_evidence_merge_v1() -> None:
    uach, screen = "env.uach", "env.screen"
    # The latest segment's reason wins, but "plan" (not attempted) never hides another reason.
    assert merge_skip_reasons(_skips((uach, "consent"), (uach, "unsupported"))) == {
        uach: "unsupported"
    }
    assert merge_skip_reasons(_skips((uach, "consent"), (uach, PLAN_REASON))) == {uach: "consent"}
    assert merge_skip_reasons(_skips((uach, PLAN_REASON), (uach, "consent"))) == {uach: "consent"}
    assert merge_skip_reasons(_skips((screen, PLAN_REASON))) == {screen: PLAN_REASON}
    # A signal with a record has no skip reason, whichever segment skipped it.
    assert merge_skip_reasons(_skips((uach, "consent")), recorded=[uach]) == {}
    later_skip = {"signals": [], "skipped": [{"id": "env.navigator", "reason": PLAN_REASON}]}
    evidence = RawEvidence.from_payloads([{"signals": [_navigator("A")]}, later_skip])
    assert evidence.signals["env.navigator"].raw == {"platform": "A"}
    assert evidence.skipped == {}
    assert Reader(evidence).status("env.navigator") == "ok"


@pytest.mark.parametrize(
    ("skips", "reason"),
    [
        ([{"reason": "unsupported"}], "skipped:unsupported"),
        ([{"reason": "unsupported", "ctx": "window"}], "skipped:unsupported"),
        ([{"reason": "unsupported", "ctx": "worker"}], "not-collected"),
        (
            [{"reason": "consent"}, {"reason": "unsupported", "ctx": "worker"}],
            "skipped:consent",
        ),
        ([{"reason": "unsupported", "ctx": None}], "not-collected"),
        ([{"reason": "unsupported", "ctx": ["window"]}], "not-collected"),
    ],
)
def test_only_a_skip_in_the_window_explains_an_absence(
    skips: list[dict[str, Any]], reason: str
) -> None:
    # r13-3: a worker without a 2D canvas sealed the identifier of a browser without one.
    payload = _golden_payload("chromium")
    payload["signals"] = [s for s in payload["signals"] if s["id"] != "render.canvas2d"]
    payload["skipped"] = [{"id": "render.canvas2d", **skip} for skip in skips]
    evidence = RawEvidence.from_payloads([payload])
    assert Reader(evidence).status("render.canvas2d") == reason
    result = FingerprintJS().compute(evidence)
    gaps = [(m.signal, m.reason) for m in result.missing if m.signal == "render.canvas2d"]
    if reason == "skipped:unsupported":
        assert gaps == [] and result.components["canvas"]["geometry"] == "unsupported"
    else:
        assert gaps == [("render.canvas2d", reason)] and result.value is None


def _segment(payload_id: str, started_at: str, *skipped: tuple[str, str]) -> dict[str, Any]:
    return {
        "payloadId": payload_id,
        "startedAt": started_at,
        "page": {"origin": "https://lab.nunchi.test", "path": f"/{payload_id}"},
        "signals": [],
        "skipped": [{"id": signal_id, "reason": reason} for signal_id, reason in skipped],
    }


def test_bundle_skip_reasons_come_from_envelopes_in_segment_order(tmp_path: Path) -> None:
    # File-name order (a, b, c) would leave env.uach at "consent"; segment order (c, a, b)
    # gives "unsupported", since b's "plan" does not count.
    envelopes = [
        _segment("p-a", "2026-12-02T00:00:01Z", ("env.uach", "unsupported")),
        _segment(
            "p-b", "2026-12-02T00:00:02Z", ("env.uach", PLAN_REASON), ("env.navigator", "consent")
        ),
        _segment(
            "p-c", "2026-12-02T00:00:00Z", ("env.uach", "consent"), ("env.screen", PLAN_REASON)
        ),
    ]
    envelopes[0]["signals"] = [_navigator("copy in the envelope")]  # records come from jsonl
    expected = {"env.screen": PLAN_REASON, "env.uach": "unsupported"}
    with_manifest = tmp_path / "manifest"
    _write_bundle(with_manifest, [_navigator("A")], envelopes, manifest=["p-c", "p-a", "p-b"])
    evidence = RawEvidence.from_bundle(with_manifest)
    assert evidence.skipped == expected
    assert evidence.signals["env.navigator"].raw == {"platform": "A"}
    assert evidence.page["path"] == "/p-b"
    reader = Reader(evidence)
    assert reader.status("env.uach") == "skipped:unsupported"
    assert report_reason(reader.status("env.screen")) == "unavailable"
    without_manifest = tmp_path / "started-at"  # no manifest: ordered by startedAt
    _write_bundle(without_manifest, [_navigator("A")], envelopes)
    assert RawEvidence.from_bundle(without_manifest).skipped == expected


def test_bundle_envelopes_are_checked(tmp_path: Path) -> None:
    stray = tmp_path / "stray"
    _write_bundle(stray, [], [_segment("p-a", ""), _segment("p-b", "")], manifest=["p-a"])
    with pytest.raises(ContractError, match="without a manifest segment"):
        RawEvidence.from_bundle(stray)
    renamed = tmp_path / "renamed"
    _write_bundle(renamed, [], [_segment("p-a", "")])
    (renamed / "client" / "payloads" / "p-a.json").rename(
        renamed / "client" / "payloads" / "x.json"
    )
    with pytest.raises(ContractError, match="does not match the file name"):
        RawEvidence.from_bundle(renamed)
    unknown = tmp_path / "unknown"  # rule 4: a skip of an unregistered id gives no reason
    _write_bundle(unknown, [], [_segment("p-a", "", ("env.no-such-signal", "consent"))])
    assert RawEvidence.from_bundle(unknown).skipped == {}
    (tmp_path / "empty").mkdir()
    with pytest.raises(BundleFormatError, match="holds no bundle"):
        RawEvidence.from_bundle(tmp_path / "empty")
    broken = tmp_path / "broken"
    _write_bundle(broken, [_navigator("A")], [])
    with (broken / "client" / "signals.jsonl").open("a", encoding="utf-8") as lines:
        lines.write(
            '{"id": "env.screen", "v": 2, "ctx": "window", "ok": true, "raw": {"w": 1e400}}\n'
        )
    with pytest.raises(BundleFormatError, match=r"signals\.jsonl:2: .*range of a double"):
        RawEvidence.from_bundle(broken)


def _record_line(signal_id: str, ctx: str, raw: Any, v: int = 1) -> dict[str, Any]:
    return {"id": signal_id, "v": v, "ctx": ctx, "ok": True, "err": None, "ms": 1, "raw": raw}


def test_server_captures_and_unregistered_ids_follow_rules_3_and_4(tmp_path: Path) -> None:
    audit, headers = "storage.persistence-audit", "net.http.headers"
    client = [
        _navigator("A"),
        _record_line(audit, "server", {"firstPartyId": "v_forged"}),  # a client claiming server
        _record_line(headers, "window", {"headers": []}),  # server-only signal, client context
        _record_line("env.future-signal", "window", {"x": 1}),  # unknown to this registry
    ]
    server = [_record_line(audit, "server", {"firstPartyId": "v_" + "a" * 32})]
    skipped = ("env.future-signal", "consent")
    _write_bundle(tmp_path, client, [_segment("p-a", "", skipped)], manifest=["p-a"])
    (tmp_path / "network").mkdir()
    (tmp_path / "network" / "signals.jsonl").write_text(json.dumps(server[0]) + "\n", "utf-8")
    evidence = RawEvidence.from_bundle(tmp_path)
    assert evidence.signals[audit].raw == {"firstPartyId": "v_" + "a" * 32}
    assert headers not in evidence.signals
    assert sorted(r.id for r in evidence.set_aside) == [headers, audit]
    assert [item["id"] for item in evidence.unknown] == ["env.future-signal"]
    assert evidence.skipped == {}
    payloads = RawEvidence.from_payloads(
        [{"signals": client, "skipped": [{"id": skipped[0], "reason": skipped[1]}]}],
        server_signals=server,
    )
    assert (payloads.signals, payloads.skipped) == (evidence.signals, evidence.skipped)


def test_bundle_lines_end_at_line_feeds_only(tmp_path: Path) -> None:
    # Canonical JSON keeps U+2028, U+2029 and U+0085 literally inside strings.
    platform = "Linux" + chr(0x2028) + "x86" + chr(0x85) + "_64" + chr(0x2029)
    _write_bundle(tmp_path, [_navigator(platform)], [])
    line = json.dumps(_navigator(platform), ensure_ascii=False)
    (tmp_path / "client" / "signals.jsonl").write_bytes((line + "\n").encode("utf-8"))
    assert RawEvidence.from_bundle(tmp_path).signals["env.navigator"].raw == {"platform": platform}


def test_a_bundle_sealed_before_the_first_payload_loads(
    tmp_path: Path, capsysbinary: pytest.CaptureFixture[bytes]
) -> None:
    tmp_path.joinpath("manifest.json").write_text(json.dumps(_manifest([])), encoding="utf-8")
    evidence = RawEvidence.from_bundle(tmp_path)
    assert (evidence.signals, evidence.session_id) == ({}, "s-adapters-test")
    # The command line reads it as a bundle too, not as a golden vector (payload.json).
    assert main(["derived", str(tmp_path), "--suite", "derive-v1"]) == 0
    sealed = capsysbinary.readouterr().out
    assert sealed == adapters_file(evidence, suite="derive-v1")
    assert json.loads(sealed)["sessionId"] == "s-adapters-test"
    for command in ("report", "compute"):
        assert main([command, str(tmp_path)]) == 0
        assert len(json.loads(capsysbinary.readouterr().out)) == len(ADAPTERS)  # all gaps


def _nested(levels: int) -> str:
    return "[" * levels + "]" * levels


def test_json_deeper_than_64_levels_is_refused_without_recursion(tmp_path: Path) -> None:
    assert read_json(_nested(MAX_JSON_DEPTH)) is not None  # [] is one level
    for levels in (MAX_JSON_DEPTH + 1, 5000):  # 5000 levels overflow the parser's own stack
        with pytest.raises(ValueError, match="nested deeper than 64 levels"):
            read_json(_nested(levels))
    deep = _record_line("env.screen", "window", json.loads(_nested(MAX_JSON_DEPTH)), v=2)
    _write_bundle(tmp_path, [deep], [])
    with pytest.raises(BundleFormatError, match="nested deeper than 64 levels"):
        RawEvidence.from_bundle(tmp_path)
    with pytest.raises(ContractError, match="nested deeper than 64 levels"):
        RawEvidence.from_payloads([{"signals": [deep]}])


def test_bundle_files_within_the_limits_are_read_and_past_them_are_not(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # evidence-bundle.md (limits on bundle files): at most 64 levels and 64 MiB, and a reader sets
    # no tighter limit of its own. The byte limit is lowered here to the size of a small file.
    assert MAX_BUNDLE_FILE_BYTES == 64 * 2**20
    deepest = _record_line("env.screen", "window", json.loads(_nested(MAX_JSON_DEPTH - 1)), v=2)
    _write_bundle(tmp_path, [deepest], [])  # the record object is the 64th level
    records = tmp_path / "client" / "signals.jsonl"
    network = tmp_path / "derived" / "network.json"
    network.parent.mkdir()
    limit = records.stat().st_size
    network.write_bytes(b"{}" + b" " * (limit - 2))
    monkeypatch.setattr(w5, "MAX_BUNDLE_FILE_BYTES", limit)
    RawEvidence.from_bundle(tmp_path)  # both files hold exactly the limit
    for path, more in ((records, b"\n"), (network, b" ")):  # a line reader, an object reader
        content = path.read_bytes()
        path.write_bytes(content + more)
        with pytest.raises(BundleFormatError, match="is larger than"):
            RawEvidence.from_bundle(tmp_path)
        path.write_bytes(content)


def test_a_blob_is_opaque_bytes_checked_against_its_digest_only(tmp_path: Path) -> None:
    # evidence-bundle.md: a reader neither requires a blob to be JSON nor bounds its nesting.
    _write_bundle(tmp_path, [], [])
    blobs = tmp_path / "client" / "blobs"
    blobs.mkdir()
    for data in (_nested(5000).encode(), b"\xff\xfe not JSON", b""):
        (blobs / f"{hashlib.sha256(data).hexdigest()}.json").write_bytes(data)
    read = RawEvidence.from_bundle(tmp_path).blobs
    assert sorted(map(len, read.values())) == sorted([0, 11, len(_nested(5000))])
    assert read.get("0" * 64) is None
    (blobs / ("0" * 64 + ".bin")).write_bytes(b"x")
    with pytest.raises(BundleFormatError, match="does not match its content hash"):
        RawEvidence.from_bundle(tmp_path).blobs.get("0" * 64)


def test_a_padded_navigator_value_leaves_the_document_small(tmp_path: Path) -> None:
    # One analysis is at most 32 MiB (evidence-bundle.md), so adapters.json grows with the
    # adapters, their components and their gaps, not with a value a client sends: every copy of
    # a large value is a digest, and a record over the limit (RAW_MAX) is gaps.
    padding = 4 * 2**20

    def pad(record: dict[str, Any]) -> None:
        if record["id"] == "env.navigator":
            record["raw"]["userAgent"] += " " + "x" * padding

    sizes = []
    for name in ("plain", "padded"):
        _bundle_from_golden("chromium", tmp_path / name)
        if name == "padded":
            _edit_record_lines(tmp_path / name, pad)
        evidence = RawEvidence.from_bundle(tmp_path / name)
        sizes.append(len(adapters_file(evidence, suite="derive-v1")))
    assert (tmp_path / "padded" / "client" / "signals.jsonl").stat().st_size > padding
    assert sizes[1] <= sizes[0] + 8192


def test_identifiers_are_written_whole(chromium: Chromium) -> None:
    # evidence-bundle.md (#49, 53e6920): an entry's value, the identifier it computed, is never cut
    # or digested; only components (the report's rule) and a gap's field and detail (cut) are.
    evidence, _ = chromium
    akamai = NETWORK["values"]["akamaiH2"] + ",h" * 2000
    network = {**NETWORK, "values": {**NETWORK["values"], "akamaiH2": akamai}}
    by_id = {e["id"]: e for e in adapters_report(evidence.replace(network=network))}
    assert by_id["akamai-h2-v1"]["value"] == akamai
    long = "f" * 5000
    result = dataclasses.replace(FingerprintJS().compute(evidence), value=long)
    assert report_entry(result)["value"] == long
