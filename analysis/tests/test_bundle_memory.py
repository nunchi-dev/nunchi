"""The memory ``load_bundle`` takes (issue #61).

A hand-crafted bundle can hold any amount of memory in the files analysis reads: parsed JSON of
tiny values takes up to 40 times its text. ``load_bundle`` keeps only what analysis uses of the
envelopes and of the records of unregistered ids, and an optional ``memory_budget`` refuses a
bundle before it parses a file that would take it past the budget.
"""

import gc
import hashlib
import json
import random
import tracemalloc
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest
from synthetic import chrome_windows_session, css_probe, page_payload, signal, write_bundle

from nunchi_analysis import evidence as evidence_module
from nunchi_analysis.adapters import evidence as adapter_evidence
from nunchi_analysis.adapters.evidence import RawEvidence, load_blobs
from nunchi_analysis.evidence import (
    BundleFormatError,
    BundleTooLargeError,
    MemoryBudget,
    StoredRecord,
    evidence_from_payloads,
    load_bundle,
    parse_cost,
    read_json,
)
from nunchi_analysis.recompute import FINGERPRINTS_FILE, recompute, verify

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
    from_payloads = RawEvidence.from_payloads([payload])  # review #105 T4: the same fields
    assert from_payloads.page == RawEvidence.from_bundle(root).page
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
    "mostly whitespace": "[" + " " * 3_000_000 + "1]",  # review #105 T1: the str's header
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
    client_data = (root / "client" / "signals.jsonl").read_bytes()
    client = parse_cost(client_data)
    network = parse_cost((root / "derived" / "network.json").read_bytes())
    # Each file alone fits (the client file while its line parses), but the client record stays
    # held while the network values parse.
    alone = max(client + len(client_data), network) + 64 * 1024
    with pytest.raises(BundleTooLargeError, match=r"network\.json"):
        load_bundle(root, memory_budget=alone)
    load_bundle(root, memory_budget=3 * (client + network))


@pytest.mark.parametrize("budget", [0, -1, 1.5, True])
def test_a_memory_budget_is_a_positive_number_of_bytes(tmp_path: Path, budget: Any) -> None:
    root = write_bundle(tmp_path / "b", [signal("env.intl", {})])
    with pytest.raises(ValueError, match="memory_budget"):
        load_bundle(root, memory_budget=budget)


MiB = 1024 * 1024


def _peak(call: Any) -> int:
    """The most memory ``call`` allocated at once."""
    gc.collect()
    tracemalloc.start()
    try:
        call()
        return tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def _estimate(root: Path, monkeypatch: pytest.MonkeyPatch) -> int:
    """The most memory the budget expected ``load_bundle`` to take at once: the least budget
    that loads ``root``."""
    most = [0]
    check = evidence_module.MemoryBudget._check

    def recorded(budget: Any, path: Path, total: int) -> None:
        most[0] = max(most[0], total)
        check(budget, path, total)

    with monkeypatch.context() as patch:
        patch.setattr(evidence_module.MemoryBudget, "_check", recorded)
        load_bundle(root, memory_budget=1 << 62)
    return most[0]


def _payloads(count: int, **fields: Any) -> list[dict[str, Any]]:
    return [
        page_payload(f"p{n:02}", f"n{n}", [], startedAt=f"2026-12-02T09:{n:02}:00.000Z", **fields)
        for n in range(count)
    ]


def _skip_reasons(tmp_path: Path) -> Path:
    """Envelopes whose skipped entries hold long reasons (review #105 M1)."""
    skipped = [{"id": "render.webgpu", "reason": "r" * (MiB // 8)} for _ in range(8)]
    return write_bundle(
        tmp_path / "skips", [signal("env.intl", {})], envelopes=_payloads(12, skipped=skipped)
    )


def _record_ids(tmp_path: Path) -> Path:
    """Envelopes whose records have long, distinct ids (review #105 M1)."""
    envelopes = [
        page_payload(
            f"p{n:02}",
            f"n{n}",
            [{"id": f"{n}-{k}-" + "q" * (MiB // 8), "ctx": "window"} for k in range(8)],
            startedAt=f"2026-12-02T09:{n:02}:00.000Z",
        )
        for n in range(12)
    ]
    return write_bundle(tmp_path / "ids", [signal("env.intl", {})], envelopes=envelopes)


@pytest.mark.parametrize("make", [_skip_reasons, _record_ids])
def test_a_memory_budget_counts_what_envelopes_leave_behind(
    tmp_path: Path, make: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #105 M1: a skip or a recorded id counted 120 bytes whatever its length, so twelve
    envelopes, each of which fit alone, held 12 MiB of strings past a budget of 4 MiB."""
    root = make(tmp_path)
    one = max(parse_cost(p.read_bytes()) for p in (root / "client" / "payloads").iterdir())
    budget = 2 * one
    assert _peak(lambda: load_bundle(root)) > budget  # loading it whole would go past
    with pytest.raises(BundleTooLargeError, match=r"payloads/p\d+\.json"):
        load_bundle(root, memory_budget=budget)
    assert _estimate(root, monkeypatch) >= _peak(lambda: load_bundle(root))


def _registered_records(tmp_path: Path) -> Path:
    lines = [signal("env.navigator", {"x": [{"": 0}] * 20_000}) for _ in range(10)]
    return write_bundle(tmp_path / "registered", lines)


def _unregistered_records(tmp_path: Path) -> Path:
    unknown = {"id": "made.up", "v": 1, "ctx": "window", "ok": True, "ms": 1}
    lines = [dict(unknown, raw=[{"": 0}] * 20_000) for _ in range(20)]
    return write_bundle(tmp_path / "unregistered", [signal("env.intl", {}), *lines])


def _css_probes(tmp_path: Path) -> Path:
    probes = [css_probe(f"n{b % 7}", b, catalog=f"c{b % 3}") for b in range(60_000)]
    return write_bundle(tmp_path / "css", [signal("env.intl", {})], css_probes=probes)


def _network_values(tmp_path: Path) -> Path:
    values = {"x": ["ab"] * 100_000}
    return write_bundle(tmp_path / "network", [signal("env.intl", {})], network=values)


def _wide_skips(tmp_path: Path) -> Path:
    skipped = [{"id": f"x{k}", "reason": "\U0001f600" * 1000, "ctx": "worker"} for k in range(500)]
    return write_bundle(
        tmp_path / "wide", [signal("env.intl", {})], envelopes=_payloads(3, skipped=skipped)
    )


ESCAPED = "y" * (8 * MiB) + '"\\'
"""8 MiB of text with one quote and one backslash: removing their escapes copied it whole."""


def _escaped_envelope(tmp_path: Path) -> Path:
    """Review #105 N1: checking an envelope copied its text up to twice, unchecked."""
    skipped = [{"id": "render.webgpu", "reason": ESCAPED}]
    return write_bundle(
        tmp_path / "escaped-envelope",
        [signal("env.intl", {})],
        envelopes=_payloads(1, skipped=skipped),
    )


def _escaped_record(tmp_path: Path) -> Path:
    """Review #105 N1: checking a line copied it, then copied its text up to twice."""
    return write_bundle(tmp_path / "escaped-record", [signal("env.navigator", {"x": ESCAPED})])


def _newline_record(tmp_path: Path) -> Path:
    """A string with any escape is decoded into a growing buffer, a quarter over its size."""
    value = "y" * (8 * MiB) + "\n"
    return write_bundle(tmp_path / "newline-record", [signal("env.navigator", {"x": value})])


@pytest.mark.parametrize(
    "make",
    [
        _skip_reasons,
        _record_ids,
        _registered_records,
        _unregistered_records,
        _css_probes,
        _network_values,
        _wide_skips,
        _escaped_envelope,
        _escaped_record,
        _newline_record,
    ],
)
def test_the_budget_expects_at_least_what_loading_takes(
    tmp_path: Path, make: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The least budget that loads a bundle is at least the most ``load_bundle`` allocates at
    once, and a budget below it refuses the bundle."""
    root = make(tmp_path)
    least = _estimate(root, monkeypatch)
    assert least >= _peak(lambda: load_bundle(root))
    load_bundle(root, memory_budget=least)
    with pytest.raises(BundleTooLargeError):
        load_bundle(root, memory_budget=least - 1)


def test_records_read_line_by_line_need_a_budget_of_about_what_they_take(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #105 L2: the records of unregistered ids hold about their text, but the budget
    counted the parse of the whole file, 19 times what loading took."""
    root = _unregistered_records(tmp_path)
    least = _estimate(root, monkeypatch)
    assert least < 2 * _peak(lambda: load_bundle(root))
    text = (root / "client" / "signals.jsonl").read_bytes()
    assert least < parse_cost(text) / 4


def test_a_memory_budget_refuses_a_file_before_reading_it(tmp_path: Path) -> None:
    """Review #105 L1: a file was read whole, at twice its size while its chunks were joined,
    before the budget was checked."""
    root = write_bundle(tmp_path / "b", [signal("env.navigator", {"x": "y" * (8 * MiB)})])
    with pytest.raises(BundleTooLargeError, match=r"signals\.jsonl"):
        load_bundle(root, memory_budget=4 * MiB)
    assert _peak(lambda: _refused(root, 4 * MiB)) < MiB


@pytest.mark.parametrize("lead", [b"", b" "])
def test_a_long_line_is_refused_before_it_is_copied(tmp_path: Path, lead: bytes) -> None:
    """Review #105 N1: a line was copied before its cost was checked, and copied again when it
    had blanks around it, so a file of one long line took twice to three times its size before
    the refusal."""
    root = write_bundle(tmp_path / "b", [signal("env.navigator", {"x": "y" * (8 * MiB)})])
    path = root / "client" / "signals.jsonl"
    path.write_bytes(lead + path.read_bytes())
    budget = 2 * path.stat().st_size
    with pytest.raises(BundleTooLargeError, match=r"signals\.jsonl"):
        load_bundle(root, memory_budget=budget)
    assert _peak(lambda: _refused(root, budget)) < budget


def test_parse_cost_copies_only_slices(monkeypatch: pytest.MonkeyPatch) -> None:
    """Review #105 N1: ``parse_cost`` copied the whole text up to twice."""
    data = json.dumps({"x": ESCAPED}).encode()
    assert _peak(lambda: parse_cost(data)) < 5 * MiB
    expected = parse_cost(data)
    monkeypatch.setattr(evidence_module, "_COST_SLICE", 7)  # slices end inside escape runs
    assert parse_cost(data) == expected


def _refused(root: Path, budget: int) -> None:
    with pytest.raises(BundleTooLargeError):
        load_bundle(root, memory_budget=budget)


def test_a_file_is_read_into_one_buffer_of_its_size(tmp_path: Path) -> None:
    """Review #105 L1: joining chunks of 1 MiB took twice the file while it was read."""
    big = tmp_path / "big.bin"
    big.write_bytes(bytes(range(256)) * (16 * 4096))  # 16 MiB
    data: list[bytes] = []
    peak = _peak(lambda: data.append(evidence_module.read_bundle_file(tmp_path, big) or b""))
    assert data[0] == big.read_bytes()
    assert peak < 17 * MiB


def test_a_refusal_gives_the_sizes_in_mib(tmp_path: Path) -> None:
    """Review #105 T5."""
    root = write_bundle(tmp_path / "b", [signal("env.navigator", {"x": [{"": 0}] * 50_000})])
    with pytest.raises(BundleTooLargeError, match=r"bytes \(\d+\.\d MiB\) of memory, more than"):
        load_bundle(root, memory_budget=2 * MiB)


# ── Envelopes, read one member and one record at a time ─────────────────────────────────────────


def _as_whole(text: str | bytes) -> Any:
    """What analysis reads of an envelope parsed whole, or the kind of failure."""
    try:
        value = read_json(text)
    except ValueError:
        return "invalid"
    if not isinstance(value, dict):
        return "not an object"
    return _what_is_read(value)


def _what_is_read(envelope: Mapping[str, Any]) -> Any:
    return (
        evidence_module._envelope(envelope),
        evidence_module.skips_from_envelope(envelope),
        evidence_module._recorded(envelope),
        envelope.get("payloadId"),
    )


def _as_pieces(text: str | bytes) -> Any:
    path = Path("p.json")
    raw = text.encode("utf-8", "surrogatepass") if isinstance(text, str) else text
    try:
        envelope = evidence_module._read_envelope(path, evidence_module._envelope_text(raw))
    except BundleFormatError as error:
        return "not an object" if "must hold a JSON object" in str(error) else "invalid"
    except ValueError:
        return "invalid"
    return _what_is_read(envelope)


def _random_value(rng: random.Random, depth: int) -> Any:
    roll = rng.random()
    if depth > 4 or roll < 0.3:
        return rng.choice([0, 1.5, -3, "s", "SharedWorkerGlobalScope", None, True, "\ud800x"])
    if roll < 0.6:
        return [_random_value(rng, depth + 1) for _ in range(rng.randint(0, 3))]
    names = ["id", "ctx", "raw", "globalScope", "a"]
    return {rng.choice(names): _random_value(rng, depth + 1) for _ in range(rng.randint(0, 3))}


def _random_envelope(rng: random.Random) -> dict[str, Any]:
    members = ["payloadId", "signals", "skipped", "sdk", "page", "nonce", "mode", "extra"]
    out: dict[str, Any] = {}
    for name in rng.sample(members, rng.randint(0, len(members))):
        if name == "signals" and rng.random() < 0.8:
            out[name] = [
                {
                    "id": rng.choice(["env.intl", "x", 1]),
                    "ctx": rng.choice(["worker", "window", None]),
                    "raw": _random_value(rng, 2),
                }
                for _ in range(rng.randint(0, 4))
            ]
        elif name == "skipped":
            out[name] = [{"id": "x", "reason": rng.choice(["r", ""])}] * rng.randint(0, 2)
        elif name in ("sdk", "page"):
            out[name] = {"version": "1", "origin": "o", "path": 5}
        else:
            out[name] = _random_value(rng, 1)
    return out


_EDITS = ["{", "}", "[", "]", ",", ":", '"', "\\", " ", "NaN", "1e999", "\x01", '"a":1', "\ud800"]


def test_envelopes_read_in_pieces_accept_and_refuse_what_read_json_does() -> None:
    rng = random.Random(61)
    for _ in range(3000):
        text = json.dumps(
            _random_envelope(rng), ensure_ascii=rng.random() < 0.5, indent=rng.choice([None, 1])
        )
        for _ in range(rng.randint(0, 3) if rng.random() < 0.5 else 0):
            at = rng.randint(0, len(text))
            text = text[:at] + rng.choice(_EDITS) + text[at + rng.randint(0, 1) :]
        assert _as_pieces(text) == _as_whole(text), text


@pytest.mark.parametrize("levels", range(60, 67))
def test_envelope_pieces_count_the_levels_that_hold_them(levels: int) -> None:
    for text in (
        '{"signals":[' + "[" * levels + "]" * levels + "]}",
        '{"extra":' + "[" * levels + "]" * levels + "}",
        '{"signals":' + '{"a":' * levels + "1" + "}" * levels + "}",
        "[" * levels + "]" * levels,
    ):
        assert _as_pieces(text) == _as_whole(text)


@pytest.mark.parametrize(
    "text",
    [
        '{"payloadId":"p","payloadId":"q"}',
        '{"payloadId":"p"} {}',
        '{"payloadId":"p",}',
        '{"signals":[{"id":"x","ctx":"window"},]}',
        '{"signals":[1 2]}',
        '{"signals" [1]}',
        "",
        "  ",
        "[]",
        "1",
        '"{}"',
        '{"\ud800":1}',
    ],
)
def test_malformed_envelopes_are_refused_as_read_json_refuses_them(text: str) -> None:
    assert _as_pieces(text) == _as_whole(text)
    assert _as_pieces(text) in ("invalid", "not an object")


@pytest.mark.parametrize("encoding", ["utf-8-sig", "utf-16", "utf-16-le", "utf-32"])
def test_envelopes_are_decoded_as_json_loads_decodes_bytes(encoding: str) -> None:
    raw = json.dumps({"payloadId": "p", "page": {"origin": "é"}}).encode(encoding)
    assert _as_pieces(raw) == _as_whole(raw)
    assert _as_pieces(raw)[3] == "p"


def test_an_envelope_with_many_records_is_never_held_parsed_whole() -> None:
    record = {"id": "env.intl", "ctx": "window", "raw": {"a": [{"": 0}] * 200}}
    raw = json.dumps({"payloadId": "p", "signals": [record] * 3000}).encode()
    whole = _parse_peak(raw)
    text = evidence_module._envelope_text(raw)
    gc.collect()
    tracemalloc.start()
    try:
        envelope = evidence_module._read_envelope(Path("p.json"), text)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert len(envelope["signals"]) == 3000
    assert peak < whole / 20


# ── One budget for everything a check reads ─────────────────────────────────────────────────────


def _stored_bundle(root: Path) -> Path:
    write_bundle(root, chrome_windows_session())
    for name, data in recompute(root).files().items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(data)
    return root


def test_recompute_and_verify_take_a_memory_budget(tmp_path: Path) -> None:
    root = _stored_bundle(tmp_path / "b")
    assert verify(root, memory_budget=1 << 30) == []
    assert recompute(root, memory_budget=1 << 30).files() == recompute(root).files()
    for call in (
        lambda: verify(root, memory_budget=1024),
        lambda: recompute(root, memory_budget=1024),
        lambda: RawEvidence.from_bundle(root, memory_budget=1024),
    ):
        with pytest.raises(BundleTooLargeError):
            call()


def test_verify_counts_what_comparing_the_stored_files_takes(tmp_path: Path) -> None:
    root = _stored_bundle(tmp_path / "b")
    needed = MemoryBudget(1 << 30)
    assert verify(root, memory_budget=needed) == []
    held = needed.held
    stored = root / FINGERPRINTS_FILE
    stored.write_text(json.dumps(json.loads(stored.read_text()), indent=2), encoding="utf-8")
    # Comparing a stored file that differs parses it and the recomputed one again.
    compare = parse_cost(stored.read_bytes()) + parse_cost(
        recompute(root).files()[FINGERPRINTS_FILE]
    )
    with pytest.raises(BundleTooLargeError, match=r"fingerprints\.json"):
        verify(root, memory_budget=held + compare // 2)
    assert verify(root, memory_budget=held + 2 * compare) != []


def _stored_extra(root: Path, extra: bytes) -> None:
    """Replace the stored ``derived/fingerprints.json`` with the recomputed one plus a member
    ``"x"`` that the recomputed one lacks, written as ``extra`` (review #120 M1)."""
    stored = root / FINGERPRINTS_FILE
    text = stored.read_bytes().rstrip()
    stored.write_bytes(text[:-1] + b',"x":' + extra + b"}\n")


@pytest.mark.parametrize(
    "extra",
    [
        pytest.param(b'"' + b"a" * (8 * MiB) + b'"', id="long-string"),
        pytest.param(b'"' + b'a\\"b\\\\' * (MiB // 2) + b'"', id="escaped-string"),
        pytest.param(b"[" + b",".join([b"1"] * (2 * MiB)) + b"]", id="long-list"),
    ],
)
def test_the_least_budget_verify_passes_with_covers_what_comparing_takes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, extra: bytes
) -> None:
    root = _stored_bundle(tmp_path / "b")
    _stored_extra(root, extra)
    most = [0]
    check = evidence_module.MemoryBudget._check

    def recorded(budget: Any, path: Path, total: int) -> None:
        most[0] = max(most[0], total)
        check(budget, path, total)

    with monkeypatch.context() as patch:
        patch.setattr(evidence_module.MemoryBudget, "_check", recorded)
        found = verify(root, memory_budget=1 << 62)
    assert [(m.file, m.pointer) for m in found] == [(FINGERPRINTS_FILE, "/x")]
    least = most[0]
    assert verify(root, memory_budget=least) == found
    peak = _peak(lambda: verify(root, memory_budget=least))
    assert peak <= least


def test_one_budget_counts_several_calls(tmp_path: Path) -> None:
    root = _stored_bundle(tmp_path / "b")
    budget = MemoryBudget(1 << 30)
    load_bundle(root, memory_budget=budget)
    once = budget.held
    assert once > 0
    load_bundle(root, memory_budget=budget)
    assert budget.held == 2 * once
    shared = MemoryBudget(once * 3 // 2)
    load_bundle(root, memory_budget=shared)
    with pytest.raises(BundleTooLargeError):
        load_bundle(root, memory_budget=shared)  # what the first call holds counts


def test_a_budget_is_not_for_an_evidence_read_already(tmp_path: Path) -> None:
    evidence = load_bundle(_stored_bundle(tmp_path / "b"))
    with pytest.raises(ValueError, match="memory_budget"):
        recompute(evidence, memory_budget=1 << 30)
    # A budget without a limit counts nothing, so it is fine (review #120 T2).
    assert recompute(evidence, memory_budget=MemoryBudget(None)).files()


def test_a_blob_past_the_budget_is_refused_before_it_is_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = b"\x89PNG" + bytes(4096)
    digest = hashlib.sha256(data).hexdigest()
    (tmp_path / "client" / "blobs").mkdir(parents=True)
    (tmp_path / "client" / "blobs" / f"{digest}.png").write_bytes(data)
    assert load_blobs(tmp_path, memory_budget=3 * len(data))[digest] == data
    reads: list[Path] = []
    monkeypatch.setattr(adapter_evidence, "read_bundle_file", lambda root, path: reads.append(path))
    with pytest.raises(BundleTooLargeError):
        load_blobs(tmp_path, memory_budget=len(data))[digest]
    assert reads == []
