import json
import random
from pathlib import Path

import pytest
from synthetic import chrome_windows_session, evidence, signal, write_bundle

from nunchi_analysis.canonical import canonical_bytes
from nunchi_analysis.recompute import (
    ANOMALIES_FILE,
    FINGERPRINTS_FILE,
    diff_documents,
    recompute,
    verify,
)
from nunchi_analysis.versioning import LATEST_SUITE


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
