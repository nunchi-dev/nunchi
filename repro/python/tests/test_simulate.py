import datetime as dt
import itertools
import json
import os
import subprocess
import sys
from collections import Counter
from pathlib import Path

import pytest
from conftest import REPO_ROOT
from nunchi_analysis.adapters import RawEvidence, adapters_report
from nunchi_analysis.contract import SIGNALS, CollectPayload
from test_fixtures import validator

from nunchi_repro.bundle import Bundle
from nunchi_repro.cli import main
from nunchi_repro.linkage import ExactMatcher, VersionAgnosticMatcher, evaluate, exact_fingerprint
from nunchi_repro.simulate import (
    RAW_VERSIONS,
    UNDEFINED,
    CohortSpec,
    SimulationError,
    SplitMix64,
    generate,
)

SPEC_PATH = REPO_ROOT / "repro" / "simulate" / "cohorts" / "illustrative-desktop.yaml"
GOLDEN = REPO_ROOT / "repro" / "fixtures" / "golden" / "chromium-linux-swiftshader"
# Records of the real engines (headless, on Linux).
ENGINES = REPO_ROOT / "analysis" / "tests" / "adapters" / "fixtures" / "golden"


@pytest.fixture(scope="module")
def spec() -> CohortSpec:
    return CohortSpec.load(SPEC_PATH)


def test_splitmix64_matches_the_reference_sequence() -> None:
    rng = SplitMix64(0)
    assert [rng.next() for _ in range(3)] == [
        0xE220A8397B1DCDAF,
        0x6E789E6AA1B965F4,
        0x06C45D188009454F,
    ]
    rng = SplitMix64(1234567)
    assert [rng.next() for _ in range(2)] == [6457827717110365317, 3203168211198807973]


def test_sampling_is_bounded_and_follows_weights() -> None:
    rng = SplitMix64(42)
    assert {rng.below(3) for _ in range(300)} == {0, 1, 2}
    counts = Counter(rng.weighted({"a": 1, "b": 3}) for _ in range(20000))
    assert 0.72 < counts["b"] / 20000 < 0.78
    assert not any(rng.chance(0.0) for _ in range(100))
    assert all(rng.chance(1.0) for _ in range(100))


def test_cohorts_are_deterministic(spec: CohortSpec) -> None:
    first = [v.payload for v in generate(spec, browsers=50, seed=3)]
    again = [v.payload for v in generate(spec, browsers=50, seed=3)]
    other = [v.payload for v in generate(spec, browsers=50, seed=4)]
    assert first == again
    assert first != other


def test_payloads_follow_the_contract(spec: CohortSpec) -> None:
    visits = generate(spec, browsers=30, seed=11)
    payload_validator = validator("collect-payload")
    for visit in visits:
        payload_validator.validate(visit.payload)
        parsed = CollectPayload.from_dict(visit.payload)
        assert parsed.mode == "full"
        assert {s.id for s in parsed.signals} == {"env.navigator", "env.hardware", "env.screen"}
    times = [visit.payload["startedAt"] for visit in visits]
    assert times == sorted(times)


def test_visits_change_the_way_the_spec_says(spec: CohortSpec) -> None:
    visits = generate(spec, browsers=400, seed=5)
    by_browser: dict[str, list] = {}
    for visit in visits:
        by_browser.setdefault(visit.browser, []).append(visit)
    updated = 0
    for history in by_browser.values():
        assert [v.index for v in history] == list(range(1, len(history) + 1))
        assert 1 <= len(history) <= 6
        for before, after in itertools.pairwise(history):
            ua_before = before.payload["signals"][0]["raw"]["userAgent"]
            ua_after = after.payload["signals"][0]["raw"]["userAgent"]
            if "browserUpdate" in after.events:
                updated += 1
                assert ua_before != ua_after
            elif "languageChange" not in after.events:
                assert ua_before == ua_after
    assert updated > 0


def raw(visit, signal_id: str) -> dict:
    return next(s["raw"] for s in visit.payload["signals"] if s["id"] == signal_id)


def test_recorded_changes_change_the_browser(spec: CohortSpec) -> None:
    # A languageChange or screenChange used to redraw from all values, the current one included:
    # about a third of the recorded changes changed nothing, and the declared rates were not met.
    visits = generate(spec, browsers=3000, seed=7)
    by_browser: dict[str, list] = {}
    for visit in visits:
        by_browser.setdefault(visit.browser, []).append(visit)
    transitions = 0
    changes: Counter[str] = Counter()
    for history in by_browser.values():
        for before, after in itertools.pairwise(history):
            transitions += 1
            changes.update(after.events)
            if "languageChange" in after.events:
                languages = raw(after, "env.navigator")["languages"]
                assert languages != raw(before, "env.navigator")["languages"]
            if "screenChange" in after.events:
                assert raw(after, "env.screen") != raw(before, "env.screen")
    # The declared probabilities (per visit after the first) are the rates of real changes.
    assert 0.04 < changes["screenChange"] / transitions < 0.06
    assert 0.006 < changes["languageChange"] / transitions < 0.014


@pytest.mark.parametrize(
    "start", ["2026-12-01T00:00:00", "2026-12-01", dt.date(2026, 12, 1), dt.datetime(2026, 12, 1)]
)
def test_a_start_without_an_offset_means_utc(spec: CohortSpec, start) -> None:
    parsed = CohortSpec.from_dict(dict(spec.source) | {"start": start})
    assert parsed.start == dt.datetime(2026, 12, 1, tzinfo=dt.UTC)


def test_cohorts_do_not_depend_on_the_local_time_zone() -> None:
    # The same spec in a process whose local time is UTC+9 (a POSIX TZ, honoured on Windows too).
    script = (
        "import sys, yaml\n"
        "from nunchi_repro.simulate import CohortSpec\n"
        "data = yaml.safe_load(open(sys.argv[1], encoding='utf-8'))\n"
        "data['start'] = '2026-12-01T00:00:00'\n"
        "print(CohortSpec.from_dict(data).start.isoformat())\n"
    )
    completed = subprocess.run(
        [sys.executable, "-c", script, str(SPEC_PATH)],
        env=os.environ | {"TZ": "KST-9"},
        capture_output=True,
        text=True,
        check=True,
    )
    assert completed.stdout.strip() == "2026-12-01T00:00:00+00:00"


def test_templates_produce_consistent_navigator_values(spec: CohortSpec) -> None:
    for visit in generate(spec, browsers=200, seed=9):
        raw = visit.payload["signals"][0]["raw"]
        assert raw["language"] == raw["languages"][0]
        if "Firefox/" in raw["userAgent"]:
            assert raw["oscpu"] is not None and raw["vendor"] == ""
            assert raw["appVersion"] in {"5.0 (Windows)", "5.0 (Macintosh)", "5.0 (X11)"}
        else:
            assert raw["oscpu"] == UNDEFINED
            assert raw["appVersion"] == raw["userAgent"].split("/", 1)[1]


def test_records_have_the_shape_the_sdk_writes(spec: CohortSpec) -> None:
    # A new raw version in the registry fails here until the simulator writes its shape.
    for signal_id, version in RAW_VERSIONS.items():
        assert version == SIGNALS[signal_id]["version"], signal_id
    golden = {}
    for signal_id in ("env.navigator", "env.screen"):  # env.hardware depends on the machine
        fixture = json.loads((GOLDEN / signal_id / "window.json").read_text(encoding="utf-8"))
        golden[signal_id] = fixture["record"]
        assert fixture["record"]["v"] == RAW_VERSIONS[signal_id]
    for visit in generate(spec, browsers=50, seed=13):
        for signal in visit.payload["signals"]:
            assert signal["v"] == RAW_VERSIONS[signal["id"]]
            if signal["id"] in golden:
                assert set(signal["raw"]) == set(golden[signal["id"]]["raw"])
        plugins = golden["env.navigator"]["raw"]["plugins"]
        assert raw(visit, "env.navigator")["plugins"] == plugins
        screen = raw(visit, "env.screen")
        assert 0 < screen["innerHeight"] < screen["outerHeight"] <= screen["height"]


@pytest.mark.parametrize(
    ("engine", "mark"), [("chromium", "Chrome/"), ("firefox", "Firefox/"), ("webkit", "Version/")]
)
def test_a_browser_lacks_what_its_engine_lacks(spec: CohortSpec, engine: str, mark: str) -> None:
    payload = json.loads((ENGINES / engine / "payload.json").read_text(encoding="utf-8"))
    real = {s["id"]: s["raw"] for s in payload["signals"] if s["ctx"] == "window"}
    absent = (None, UNDEFINED)
    visits = [
        visit
        for visit in generate(spec, browsers=100, seed=17)
        if mark in raw(visit, "env.navigator")["userAgent"]
    ]
    assert visits
    assert set(raw(visits[0], "env.hardware")) == set(real["env.hardware"])
    for visit in visits:
        for signal_id in RAW_VERSIONS:
            simulated = raw(visit, signal_id)
            assert {n: v for n, v in real[signal_id].items() if v in absent} == {
                n: v for n, v in simulated.items() if n in real[signal_id] and v in absent
            }, signal_id


def test_a_jsvalue_in_a_template_is_a_value(spec: CohortSpec) -> None:
    templates = dict(spec.templates)
    templates["env.navigator"] = templates["env.navigator"] | {"cpuClass": {"$js": "nan"}}
    data = dict(spec.source) | {"templates": templates}
    visit = generate(CohortSpec.from_dict(data), browsers=1, seed=1)[0]
    assert raw(visit, "env.navigator")["cpuClass"] == {"$js": "nan"}


def test_invalid_specs_are_rejected(spec: CohortSpec) -> None:
    data = dict(spec.source)
    with pytest.raises(SimulationError, match="declared earlier"):
        CohortSpec.from_dict(data | {"variables": {"browser": {"given": "os", "x": {"a": 1}}}})
    with pytest.raises(SimulationError, match="positive integer"):
        CohortSpec.from_dict(data | {"variables": {"os": {"windows": 0}}})
    with pytest.raises(SimulationError, match="required"):
        CohortSpec.from_dict(data | {"variables": {"os": {"windows": 1}}})
    with pytest.raises(SimulationError, match="specVersion"):
        CohortSpec.from_dict(data | {"specVersion": 2})


def test_linkage_metrics_on_a_hand_made_example() -> None:
    # Browsers a (3 visits) and b (2 visits). The matcher splits a and merges one visit of a with b.
    truth = ["a", "a", "a", "b", "b"]
    keys = ["k1", "k1", "k2", "k2", "k2"]
    prints = ["p1", "p1", "p2", "p3", "p3"]
    report = evaluate("test", keys, truth, prints)
    # Linked pairs: k1 {a,a}: 1 true; k2 {a,b,b}: 3 pairs, 1 true. Same-browser pairs: 3 + 1.
    assert report.precision == pytest.approx(2 / 4)
    assert report.recall == pytest.approx(2 / 4)
    assert report.false_merge_rate == 1.0  # both a and b share k2
    assert report.split_rate == 0.5  # a has two keys
    assert report.fingerprint_merge_rate == pytest.approx(2 / 3)  # p2 and p3 share k2
    assert report.to_json()["falseMergeRate"] == 1.0


def test_matchers_trade_splits_for_merges(spec: CohortSpec) -> None:
    payloads = [v.payload for v in generate(spec, browsers=300, seed=2)]
    truth = [v.browser for v in generate(spec, browsers=300, seed=2)]
    prints = [exact_fingerprint(p) for p in payloads]
    exact = evaluate("exact", ExactMatcher().keys(payloads), truth, prints)
    agnostic = evaluate("version-agnostic", VersionAgnosticMatcher().keys(payloads), truth, prints)
    assert exact.fingerprint_merge_rate == 0.0
    assert agnostic.split_rate < exact.split_rate  # survives browser updates
    assert agnostic.clusters < exact.clusters


def test_simulate_and_linkage_commands(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    out = tmp_path / "cohort"
    args = ["simulate", "--spec", str(SPEC_PATH), "--browsers", "5", "--seed", "1", "--out"]
    assert main([*args, str(out), "--bundles"]) == 0
    summary = json.loads((out / "cohort.json").read_text())
    assert summary["origin"] == "synthetic" and summary["illustrative"] is True
    bundles = sorted((out / "bundles").iterdir())
    assert len(bundles) == summary["visits"]
    assert all(Bundle.open(root).verify().ok for root in bundles)
    assert Bundle.open(bundles[0]).manifest["origin"] == "synthetic"
    # ADR 0007: synthetic bundles hold the client part only. Network values would need parsed
    # fields as raw records (never bytes), and p0f and JA4T need a SYN packet they cannot have.
    paths = {entry["path"] for root in bundles for entry in Bundle.open(root).manifest["files"]}
    assert all(path.startswith("client/") for path in paths)
    # The adapters read the records: neither another raw version nor a field that is left out.
    adapters = adapters_report(RawEvidence.from_bundle(bundles[0]))
    gaps = [gap for entry in adapters for gap in entry.get("missing", [])]
    assert adapters and not [gap for gap in gaps if gap["signal"] in RAW_VERSIONS]
    assert main([*args, str(tmp_path / "again")]) == 0
    assert (tmp_path / "again" / "payloads.jsonl").read_bytes() == (
        out / "payloads.jsonl"
    ).read_bytes()
    capsys.readouterr()
    assert main(["linkage", "--cohort", str(out), "--matcher", "exact", "--json"]) == 0
    report = json.loads(capsys.readouterr().out)["reports"][0]
    assert report["matcher"] == "exact" and report["browsers"] == 5
