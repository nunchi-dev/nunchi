import hashlib
import json
import random
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from synthetic import (
    bundle_at_collect_limits,
    chrome_windows_session,
    consistent_session,
    evidence,
    signal,
    write_bundle,
)

from nunchi_analysis.canonical import canonical_bytes, canonical_json, digest
from nunchi_analysis.evidence import load_bundle, read_json
from nunchi_analysis.normalize import normalize_evidence
from nunchi_analysis.recompute import (
    ADAPTERS_FILE,
    ANOMALIES_FILE,
    FINGERPRINTS_FILE,
    MAX_INLINE_BYTES,
    diff_documents,
    embedded,
    recompute,
    verify,
)
from nunchi_analysis.rules.engine import PARAM_ITEMS_MAX, PARAM_TEXT_MAX, hit, ok
from nunchi_analysis.versioning import LATEST_SUITE, SUITES


def shuffled_keys(value: object, rng: random.Random) -> object:
    """Same JSON value with object keys in a random insertion order."""
    if isinstance(value, dict):
        keys = list(value)
        rng.shuffle(keys)
        return {key: shuffled_keys(value[key], rng) for key in keys}
    if isinstance(value, list):
        return [shuffled_keys(item, rng) for item in value]
    return value


def test_recompute_is_deterministic_across_runs_and_sources(tmp_path: Path) -> None:
    records = chrome_windows_session()
    root = write_bundle(tmp_path / "bundle", records)
    from_disk = recompute(root).files()
    from_memory = recompute(evidence(records)).files()
    again = recompute(root).files()
    assert from_disk == again == from_memory
    assert from_disk[FINGERPRINTS_FILE].endswith(b"\n")


@pytest.mark.parametrize("seed", range(5))
def test_key_order_and_unrelated_record_order_do_not_matter(seed: int) -> None:
    rng = random.Random(seed)
    records = chrome_windows_session()
    baseline = recompute(evidence(records)).files()
    permuted = [shuffled_keys(r, rng) for r in records]
    rng.shuffle(permuted)
    assert recompute(evidence(permuted)).files() == baseline


def test_raw_changes_change_the_signal_hash() -> None:
    base = recompute(evidence(chrome_windows_session())).fingerprints
    changed = recompute(
        evidence(chrome_windows_session(env_hardware={"hardwareConcurrency": 16}))
    ).fingerprints
    assert (
        base["signals"]["env.hardware"]["window"]["hash"]
        != changed["signals"]["env.hardware"]["window"]["hash"]
    )
    assert (
        base["signals"]["env.intl"]["window"]["hash"]
        == changed["signals"]["env.intl"]["window"]["hash"]
    )


def test_failed_records_are_listed_without_a_hash() -> None:
    entry = recompute(evidence(chrome_windows_session())).fingerprints["signals"]["render.webgpu"]
    assert entry == {"window": {"err": "TimeoutError", "ok": False, "timedOut": True, "v": 1}}


def test_documents_record_suite_and_algorithms() -> None:
    derived = recompute(evidence(chrome_windows_session()))
    assert derived.suite == LATEST_SUITE
    assert derived.fingerprints["suite"] == LATEST_SUITE
    assert derived.fingerprints["derivedVersion"] == 1
    algorithms = derived.algorithms()
    assert algorithms["suite"] == LATEST_SUITE
    assert algorithms["signalHash"] == "signal-hash-v1"
    assert algorithms["canonical"] == "canonical-json-v1"


@pytest.mark.parametrize("suite", sorted(SUITES))
def test_documents_use_the_slots_of_their_suite(suite: str) -> None:
    derived = recompute(evidence(chrome_windows_session()), suite=suite)
    assert (derived.adapters is None, derived.anomalies is None) == (
        not SUITES[suite].adapters,
        SUITES[suite].rules is None,
    )
    slots = SUITES[suite].algorithms()
    for slot, algo in derived.algorithms().items():
        assert slots.get(slot, algo) == algo, slot
    if derived.adapters is not None:
        ids = [entry["id"] for entry in derived.adapters["adapters"]]
        assert ids == list(SUITES[suite].adapters)
        assert set(ids) <= set(slots.values()) and set(derived.adapters["algorithms"]) <= set(slots)


def test_a_directory_named_by_no_session_still_recomputes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = write_bundle(tmp_path / "bundle", chrome_windows_session())
    (root / "manifest.json").unlink()
    monkeypatch.chdir(root)
    derived = recompute(".")  # not sealed yet, and "." has no name
    assert {document["sessionId"] for document in derived.documents.values()} == {""}


def test_hash_vectors_are_frozen() -> None:
    """signal-hash-v1 is frozen: these vectors may only change together with a new id."""
    records = [
        signal("env.hardware", {"hardwareConcurrency": 8, "deviceMemory": 8, "maxTouchPoints": 0}),
        signal("env.intl", {"timeZone": "Asia/Seoul", "locale": "ko-KR"}),
    ]
    signals = recompute(evidence(records)).fingerprints["signals"]
    assert signals["env.hardware"]["window"]["hash"] == "02e8213b30527690fc0ff11da30a3dc3"
    assert signals["env.intl"]["window"]["hash"] == "0db85f981794abcc9d0c6a5d852927a3"


def test_verify_accepts_reproduced_files_and_reports_tampering(tmp_path: Path) -> None:
    root = write_bundle(tmp_path / "bundle", chrome_windows_session())
    for name, data in recompute(root).files().items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(data)
    assert verify(root) == []

    stored = json.loads((root / FINGERPRINTS_FILE).read_text(encoding="utf-8"))
    stored["signals"]["env.intl"]["window"]["hash"] = "0" * 32
    (root / FINGERPRINTS_FILE).write_bytes(canonical_bytes(stored) + b"\n")
    mismatches = verify(root)
    assert [m.pointer for m in mismatches] == ["/signals/env.intl/window/hash"]
    assert mismatches[0].stored == "0" * 32


def test_verify_reports_missing_and_reformatted_files(tmp_path: Path) -> None:
    root = write_bundle(tmp_path / "bundle", chrome_windows_session())
    missing = verify(root)
    assert [(m.file, m.pointer) for m in missing] == [
        (ADAPTERS_FILE, ""),
        (ANOMALIES_FILE, ""),
        (FINGERPRINTS_FILE, ""),
    ]

    document = recompute(root, suite="derive-v1").fingerprints
    (root / FINGERPRINTS_FILE).parent.mkdir(parents=True, exist_ok=True)
    (root / FINGERPRINTS_FILE).write_text(json.dumps(document, indent=2), encoding="utf-8")
    reformatted = verify(root)
    assert [(m.file, m.pointer) for m in reformatted] == [(FINGERPRINTS_FILE, "")]


def test_diff_documents_uses_json_pointers() -> None:
    left = {"a": {"b/c": 1, "d": [1, 2]}, "x": 1}
    right = {"a": {"b/c": 2, "d": [1, 3]}, "y": 1}
    pointers = [m.pointer for m in diff_documents(left, right)]
    assert pointers == ["/a/b~1c", "/a/d/1", "/x", "/y"]


def test_diff_documents_compares_canonical_forms() -> None:
    """Values differ when their canonical forms do, also where no long value is written out."""
    left = {"n": 1, "b": True, "z": None, "s": "é", "l": [1], "m": {}, "k": "1", "e": []}
    right = {"n": 1.0, "b": 1, "z": False, "s": "é", "l": [1, 2], "m": [], "k": 1, "e": {}}
    pointers = [m.pointer for m in diff_documents(left, right)]
    assert pointers == ["/b", "/e", "/k", "/l", "/m", "/z"]
    found = diff_documents({"x": "a" * 10}, {})
    assert [(m.pointer, m.stored, m.recomputed) for m in found] == [("/x", "a" * 10, None)]


# Review round 5: a document that embeds raw values may place one at most 8 levels deeper than in
# its payload, and must keep within 64 levels and 64 MiB (evidence-bundle.md, "Limits on bundle
# files"); the capture server takes the derived documents of a session in one upload of 32 MiB.


def test_values_up_to_the_inline_limit_are_copied_in_full() -> None:
    fits = "x" * (MAX_INLINE_BYTES - 2)  # and two quotes
    assert embedded(fits) == fits
    assert embedded(None) is None
    over = fits + "x"
    assert embedded(over) == {
        "$digest": hashlib.sha256(f'"{over}"'.encode()).hexdigest(),
        "bytes": MAX_INLINE_BYTES + 1,
    }
    assert len(embedded(over)["$digest"]) == 64


def test_a_value_too_deep_for_its_place_is_digested() -> None:
    deep: list[Any] = []
    for _ in range(59):
        deep = [deep]  # 60 levels: a layer component sits inside four
    assert embedded(deep, level=4) == deep
    deeper = [deep]
    assert embedded(deeper, level=4) == _digest_form(deeper)
    assert embedded({"a": deeper}) == {"a": deeper}  # 62 levels at the top


def _digest_form(value: Any) -> dict[str, Any]:
    data = canonical_bytes(value)
    return {"$digest": hashlib.sha256(data).hexdigest(), "bytes": len(data)}


def _inflated_session(size: int) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """A session whose failed canvas collector's error name and time zone, both copied into
    fingerprints.json, are ``size`` characters long."""
    long = {"error": "E" + "x" * size, "timeZone": "Z" + "x" * size}
    records = chrome_windows_session(
        {"env.intl": {"timeZone": long["timeZone"]}}, drop=["render.canvas2d"]
    )
    records.append(signal("render.canvas2d", ok=False, err=(long["error"], "failed")))
    return records, long


def test_a_value_holding_a_digest_member_is_digested() -> None:
    """Contract #49 (53e6920) reserves the member name $digest for the digest form: a value that
    holds an object with a $digest member, at any depth, is digested whatever its size, so a
    small object a client made up cannot pass for a digest."""
    fake = {"$digest": "0" * 64, "bytes": 5_000_000}
    nested = {"probes": [1, {"inner": [fake]}]}
    for value in (fake, nested):
        assert len(canonical_bytes(value)) <= MAX_INLINE_BYTES
        assert embedded(value) == _digest_form(value)
        assert embedded(value, level=4) == _digest_form(value)
    lookalikes = ["$digest", ['"$digest":', {"$digests": 1}], {'x"$digest': 1, "y": {"$Digest": 2}}]
    for value in lookalikes:
        assert embedded(value) == value  # the name in a string, or another name, is no member


def test_fingerprints_do_not_grow_with_what_a_client_sends() -> None:
    # Both sizes are over what the adapters read of a record (RAW_MAX).
    small = recompute(evidence(_inflated_session(200_000)[0])).files()
    records, long = _inflated_session(1_000_000)
    derived = recompute(evidence(records))
    for name, data in derived.files().items():
        assert len(data) < 64 * 1024 and abs(len(data) - len(small[name])) < 64

    fingerprints = derived.documents[FINGERPRINTS_FILE]
    entry = fingerprints["signals"]["render.canvas2d"]["window"]
    assert entry["err"] == _digest_form(long["error"])
    layers = fingerprints["layers"]
    assert layers["deviceFP"]["components"]["timeZone"] == _digest_form(long["timeZone"])
    browser = dict(layers["browserFP"]["components"])
    assert browser["render.canvas2d"] == _digest_form("err:" + long["error"])
    browser["render.canvas2d"] = "err:" + long["error"]  # the layer hashes the full value
    assert layers["browserFP"]["value"] == digest("browser-fp-v1", browser)


def test_params_hold_bounded_strings_and_arrays() -> None:
    """Params have no digest form, so the bundle contract cuts a string to 256 characters, the
    last of which is "…", and an array to its first 64 items."""
    long = "é" * 1000
    cut = long[: PARAM_TEXT_MAX - 1] + "…"
    assert len(cut) == PARAM_TEXT_MAX == 256 and PARAM_ITEMS_MAX == 64
    addresses = [f"198.51.100.{i}" for i in range(100)]
    outcome = hit("x", {"renderer": long, "srflx": addresses, "names": [long], "n": 3})
    assert outcome.params == {
        "renderer": cut,
        "srflx": addresses[:PARAM_ITEMS_MAX],
        "names": [cut],
        "n": 3,
    }
    small = {"short": "é" * PARAM_TEXT_MAX, "few": addresses[:PARAM_ITEMS_MAX], "none": None}
    assert ok("y", small).params == small


def _inflated_renderer(size: int) -> tuple[list[dict[str, Any]], str]:
    """A session whose WebGL renderer, cited by a rule and copied into its params, is ``size``
    characters longer than a real one."""
    renderer = "ANGLE (NVIDIA " + "x" * size + ")"
    records = chrome_windows_session({"render.webgl-params": {"unmaskedRenderer": renderer}})
    return records, renderer


def test_anomalies_do_not_grow_with_what_a_client_sends() -> None:
    small = recompute(evidence(_inflated_renderer(100_000)[0])).files()[ANOMALIES_FILE]
    records, renderer = _inflated_renderer(1_000_000)
    derived = recompute(evidence(records))
    data = derived.files()[ANOMALIES_FILE]
    assert len(data) < 64 * 1024 and abs(len(data) - len(small)) < 64

    results = derived.documents[ANOMALIES_FILE]["results"]
    gpu = next(result for result in results if result["ruleId"] == "webgl-renderer-vs-ua")
    cited = [c["value"] for c in gpu["evidence"] if c["signal"] == "render.webgl-params"]
    assert _digest_form(renderer) in cited
    assert gpu["params"]["renderer"] == renderer[: PARAM_TEXT_MAX - 1] + "…"


MARK = "mrk"


def _members(node: Any, path: tuple[Any, ...] = ()) -> Iterator[tuple[Any, ...]]:
    """The path of every member, and of the first entry of every array, or two if it holds
    plain values."""
    if isinstance(node, dict):
        items: list[tuple[Any, Any]] = list(node.items())
    elif isinstance(node, list):
        items = list(enumerate(node))[: 1 if node and isinstance(node[0], dict | list) else 2]
    else:
        return
    for key, value in items:
        yield (*path, key)
        yield from _members(value, (*path, key))


def _put(node: Any, path: tuple[Any, ...], value: Any) -> Any:
    """``node`` with ``value`` at ``path``; what is not on the path is shared."""
    if not path:
        return value
    copied = dict(node) if isinstance(node, dict) else list(node)
    copied[path[0]] = _put(node[path[0]], path[1:], value)
    return copied


@pytest.mark.parametrize("value", [[MARK], {MARK: MARK}], ids=["list", "object"])
def test_no_document_holds_the_text_python_writes_for_a_value(value: Any) -> None:
    """Review analysis-rules-verdicts-r16-1: ``str()`` of a list or an object quotes the strings
    in it by Python's Unicode version. What a document holds as a hash is read before it is
    hashed (the adapters' components: tests/adapters/test_adapters_fuzz.py)."""
    voice = {"name": "Microsoft A", "voiceURI": "com.apple.a", "localService": True}
    client, server = consistent_session(
        client={  # rules hit that write what they found into their params
            "audio.speech-voices": {"voices": [voice, voice]},
            "ext.automation": {"globalMarkers": ["_phantom"]},
            "engine.lie-detection": {"members": [{"member": "get:x", "native": False}]},
        }
    )
    records = client + server
    quoted = (f"['{MARK}", f"{{'{MARK}", f"'{MARK}'")
    rules = {row["ref"] for row in recompute(evidence(records)).documents[ANOMALIES_FILE]["results"]
             if row["status"] == "hit"}  # fmt: skip
    assert {"R21", "R23", "I03"} <= rules
    for index, record in enumerate(records):
        for path in _members(record["raw"]):
            changed = [*records]
            changed[index] = record | {"raw": _put(record["raw"], path, value)}
            session = evidence(changed)
            found = [data.decode() for data in recompute(session).files().values()]
            norm = normalize_evidence(session).records(record["id"])[record["ctx"]]
            fields = canonical_json(dict(norm.fields))
            assert MARK in fields, (record["id"], path)
            for text in (*found, fields):
                assert not any(q in text for q in quoted), (record["id"], path)


def test_a_cited_object_holding_a_digest_member_is_digested() -> None:
    """Contract #49 reserves the member name $digest for the digest form, so a client object that
    holds a $digest member is cited in digest form, however small, and cannot pass for one."""
    fake = {"$digest": "0" * 64, "bytes": 5_000_000}
    math = next(r["raw"]["results"] for r in chrome_windows_session() if r["id"] == "engine.math")
    for results in ({**math, **fake}, {**math, "x": [fake]}):
        assert len(canonical_bytes(results)) <= MAX_INLINE_BYTES
        records = chrome_windows_session({"engine.math": {"results": results}})
        rows = recompute(evidence(records)).documents[ANOMALIES_FILE]["results"]
        rule = next(row for row in rows if row["ruleId"] == "math-vs-engine")
        cited = [c["value"] for c in rule["evidence"] if c["path"] == "/raw/results"]
        assert cited == [_digest_form(results)]


def test_rules_cite_a_user_agent_at_the_collect_limits_in_digest_form(tmp_path: Path) -> None:
    """Contract #49: in a session at the collect limits, the user agent is as large as a payload
    allows. Every rule that reads it cites its digest form, and every param keeps within the
    contract's cuts."""
    root, agent = bundle_at_collect_limits(tmp_path / "b")
    anomalies = read_json(recompute(root).files()[ANOMALIES_FILE])
    cited = [
        citation["value"]
        for result in anomalies["results"]
        for citation in result["evidence"]
        if citation["signal"] == "env.navigator" and citation["path"] == "/raw/userAgent"
    ]
    assert len(cited) >= 3 and all(value == _digest_form(agent) for value in cited)
    for result in anomalies["results"]:
        for value in result["params"].values():
            items = value if isinstance(value, list) else [value]
            assert len(items) <= PARAM_ITEMS_MAX
            assert all(len(item) <= PARAM_TEXT_MAX for item in items if isinstance(item, str))


def test_a_session_at_the_collect_limits_is_read_and_analysed(tmp_path: Path) -> None:
    """Contract #49: every reader accepts a bundle at the collect limits, here one payload of
    16 MiB that is nearly all a user agent made of commas, which a reader once counted as
    elements. One analysis of it stays far within the 32 MiB it may hold."""
    root, agent = bundle_at_collect_limits(tmp_path / "b")
    bundle = load_bundle(root)
    assert bundle.raw("env.navigator")["userAgent"] == agent
    assert [envelope["payloadId"] for envelope in bundle.envelopes] == ["p_limits"]
    assert bundle.network == {"ja4": "t13d1516h2_x_y"}
    files = recompute(root).files()
    assert sum(len(data) for data in files.values()) < 2**20
