"""A record of a raw version the adapters do not read is a gap, ``raw-version:<v>``.

The adapters read the W9-contract §2 shapes, which seven collectors write under version 2. The SDK
on ``main`` still writes ``env.navigator`` version 1, which lists plugin names where version 2
has plugin objects (review round 1, cross-payload-path-4).
"""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path
from typing import Any

import pytest
from adapter_inputs import complete

from nunchi_analysis.adapters.base import Requirement, earlier_versions
from nunchi_analysis.adapters.evidence import RAW_VERSIONS, RawEvidence, SignalRecord
from nunchi_analysis.adapters.registry import ADAPTERS, reverse_index
from nunchi_analysis.adapters.report import adapters_document, adapters_report, report_reason
from nunchi_analysis.contract import SIGNALS, SignalResult

Chromium = tuple[RawEvidence, dict[str, Any]]
SDK = Path(__file__).parent / "fixtures" / "sdk"
SDK_NAVIGATOR_V1 = SDK / "env.navigator.v1.json"


def _with_record(evidence: RawEvidence, record: SignalRecord) -> RawEvidence:
    return dataclasses.replace(
        evidence, signals={**evidence.signals, record.id: record}, contexts={}
    )


def test_every_signal_the_adapters_read_has_a_raw_version() -> None:
    assert set(RAW_VERSIONS) == set(reverse_index())
    assert set(RAW_VERSIONS) <= set(SIGNALS)
    bumped = {signal for signal, version in RAW_VERSIONS.items() if version != 1}
    assert bumped == {
        "env.navigator",
        "env.uach",
        "env.screen",
        "render.canvas2d",
        "render.fonts",
        "render.webgl-image",
        "audio.offline.compressor",
        "audio.offline.variants",
    }


@pytest.mark.skipif(not SDK_NAVIGATOR_V1.exists(), reason="capture_sdk.py output not recorded")
def test_the_sdk_navigator_version_1_is_a_version_gap(chromium: Chromium) -> None:
    captured = json.loads(SDK_NAVIGATOR_V1.read_text(encoding="utf-8"))["record"]
    record = SignalRecord.from_result(SignalResult.from_dict(captured))
    assert (record.id, record.v) == ("env.navigator", 1)
    _assert_version_gap(_with_record(complete(chromium[0]), record), "env.navigator", 1)


def test_plugin_names_under_version_1_are_a_version_gap(chromium: Chromium) -> None:
    # The SDK's version 1 shape: plugins as names (review reproduction).
    evidence = complete(chromium[0])
    raw = dict(evidence.signals["env.navigator"].raw, plugins=["PDF Viewer", "Chrome PDF Viewer"])
    old = SignalRecord(id="env.navigator", ok=True, raw=raw, v=1)
    _assert_version_gap(_with_record(evidence, old), "env.navigator", 1)


def _audio_variants(chromium: Chromium, version: int) -> RawEvidence:
    evidence = complete(chromium[0])
    record = dataclasses.replace(evidence.signals["audio.offline.variants"], v=version)
    return _with_record(evidence, record)


def test_thumbmarkjs_reads_audio_variants_version_1_signifyd_does_not(chromium: Chromium) -> None:
    # Version 2 replaced panner-hrtf with panner-equalpower (W2 nunchi-dev/nunchi#60). The
    # thumbmark variant, all ThumbmarkJS reads, did not change; Signifyd's model hashes every
    # variant, so version 1 would give it another value for the same browser.
    current = {e["id"]: e for e in adapters_report(_audio_variants(chromium, 2))}
    earlier = {e["id"]: e for e in adapters_report(_audio_variants(chromium, 1))}
    assert current["thumbmarkjs-v1"]["value"] is not None
    assert earlier["thumbmarkjs-v1"] == current["thumbmarkjs-v1"]
    signifyd = earlier["signifyd-model-v1"]
    assert signifyd["value"] is None
    assert {(m["signal"], m["detail"]) for m in signifyd["missing"]} == {
        ("audio.offline.variants", "raw-version:1")
    }
    others = set(current) - {"thumbmarkjs-v1", "signifyd-model-v1"}
    assert all(earlier[i] == current[i] for i in others)


# A variant name of each signal, for its pngCore entry.
_PNG_CORE_VARIANT = {"render.canvas2d": "fpjs-text", "render.webgl-image": "blend-triangles"}


def _png_core_versions(
    chromium: Chromium, signal: str, versions: tuple[int, int]
) -> tuple[RawEvidence, RawEvidence]:
    evidence = complete(chromium[0])
    record = evidence.signals[signal]
    earlier = dataclasses.replace(record, v=versions[0])
    entry = {"name": _PNG_CORE_VARIANT[signal], "sha256": "0" * 64, "extraChunks": ["deBG"]}
    current = dataclasses.replace(record, v=versions[1], raw={**record.raw, "pngCore": [entry]})
    return _with_record(evidence, earlier), _with_record(evidence, current)


@pytest.mark.parametrize(("signal", "versions"), [("render.canvas2d", (2, 3)),
                                                  ("render.webgl-image", (1, 2))])  # fmt: skip
def test_the_png_cores_change_no_adapter(
    chromium: Chromium, signal: str, versions: tuple[int, int]
) -> None:
    # R1 3 and R7 2 add only the top-level pngCore; every adapter reads the variants, which are the
    # same in R1 2 and R7 1, so both versions give every adapter the same result.
    earlier, current = _png_core_versions(chromium, signal, versions)
    assert adapters_report(earlier) == adapters_report(current)
    readers = {a.id for a in ADAPTERS if signal in {r.signal for r in a.requires}}
    assert readers
    for entry in adapters_report(current):
        if entry["id"] in readers:
            assert "raw-version" not in json.dumps(entry["missing"])


def test_an_audio_variants_version_no_adapter_reads_is_a_version_gap(chromium: Chromium) -> None:
    _assert_version_gap(_audio_variants(chromium, 3), "audio.offline.variants", 3)


def test_earlier_versions_need_every_declared_field_unchanged() -> None:
    a2 = "audio.offline.variants"
    assert earlier_versions([Requirement(a2, ("variants[thumbmark]",))]) == {a2: frozenset({1})}
    assert earlier_versions([Requirement(a2, ("*",))]) == {}
    assert earlier_versions([Requirement(a2)]) == {}
    both = [Requirement(a2, ("variants[thumbmark]",)), Requirement(a2, ("variants[iir]",))]
    assert earlier_versions(both) == {}
    assert earlier_versions([Requirement("env.navigator", ("userAgent",))]) == {}


def test_a_record_that_claims_version_2_with_plugin_names_is_malformed(chromium: Chromium) -> None:
    evidence = complete(chromium[0])
    raw = dict(evidence.signals["env.navigator"].raw, plugins=["PDF Viewer", "Chrome PDF Viewer"])
    mislabelled = _with_record(evidence, SignalRecord(id="env.navigator", ok=True, raw=raw, v=2))
    entries = {e["id"]: e for e in adapters_report(mislabelled)}
    for adapter_id in (
        "fingerprintjs-v1",
        "thumbmarkjs-v1",
        "clientjs-v1",
        "sift-science-model-v1",
    ):
        gaps = {(m["signal"], m["detail"]) for m in entries[adapter_id]["missing"]}
        assert ("env.navigator", "malformed") in gaps, adapter_id
        assert entries[adapter_id]["value"] is None


@pytest.mark.parametrize(
    ("signal", "change"),
    [
        ("env.navigator", {"userAgent": None}),  # the SDK's NavigatorRaw allows null
        ("env.uach", {"brands": 5}),
    ],
)
def test_sdk_legal_and_crafted_values_are_gaps(
    chromium: Chromium, signal: str, change: dict[str, Any]
) -> None:
    evidence = complete(chromium[0])
    raw = dict(evidence.signals[signal].raw, **change)
    changed = evidence.replace(raw={signal: raw})
    entries = adapters_report(changed)
    adapters_document(changed, suite="derive-v1", session_id="s_versions")
    affected = [e for e in entries if any(m["signal"] == signal for m in e["missing"])]
    assert affected, "some adapter reads the field"
    assert all(e["value"] is None for e in affected)


def _assert_version_gap(evidence: RawEvidence, signal: str, version: int) -> None:
    entries = adapters_report(evidence)  # never raises
    adapters_document(evidence, suite="derive-v1", session_id="s_versions")
    readers = {
        adapter.id for adapter in ADAPTERS if any(r.signal == signal for r in adapter.requires)
    }
    gapped = set()
    for entry in entries:
        gaps = [m for m in entry["missing"] if m["signal"] == signal]
        if gaps:
            gapped.add(entry["id"])
            assert entry["value"] is None
            assert {(m["detail"], m["reason"]) for m in gaps} == {
                (f"raw-version:{version}", "unavailable")
            }
    assert gapped == readers
    assert report_reason(f"raw-version:{version}") == "unavailable"
