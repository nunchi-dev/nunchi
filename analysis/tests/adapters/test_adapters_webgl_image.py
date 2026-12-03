"""render.webgl-image of a browser that has the WebGL interface and creates no context.

W2's SDK records that browser (headless Firefox on Linux without GL, ``webgl.disabled``,
Chromium's ``--disable-3d-apis``) as a successful signal with ``contextType: null`` and every
variant carrying the error and no image, where a browser without the interface is skipped as
``unsupported`` (review sdk-render-r3-1). ThumbmarkJS's ``getWebGL`` returns
``{webgl: 'unsupported'}`` in both, and the measurement-set model has no image to read in either,
so both records give the same report. ``fixtures/sdk/render.webgl-image.no-context.json`` is the
record W2's collector writes (``golden/capture_sdk_webgl.mjs``).
"""

from __future__ import annotations

import copy
import dataclasses
import json
from pathlib import Path
from typing import Any

import pytest
from adapter_inputs import complete
from conftest import ENGINES, load_golden

from nunchi_analysis.adapters.base import Missing
from nunchi_analysis.adapters.evidence import RawEvidence, SignalRecord
from nunchi_analysis.adapters.registry import ADAPTERS
from nunchi_analysis.adapters.report import adapters_report
from nunchi_analysis.adapters.thumbmark import ThumbmarkJS
from nunchi_analysis.adapters.vendor_models import FingerprintProModel
from nunchi_analysis.contract import SignalResult

IMAGE = "render.webgl-image"
SDK_NO_CONTEXT = Path(__file__).parent / "fixtures" / "sdk" / "render.webgl-image.no-context.json"
UNSUPPORTED = {"webgl": "unsupported"}
ABSENT = object()


def _sdk_record() -> SignalRecord:
    captured = json.loads(SDK_NO_CONTEXT.read_text(encoding="utf-8"))["record"]
    return SignalRecord.from_result(SignalResult.from_dict(captured))


def _with(evidence: RawEvidence, record: SignalRecord | None) -> RawEvidence:
    """``evidence`` with ``record`` as its WebGL image record, or skipped as unsupported."""
    signals = {k: v for k, v in evidence.signals.items() if k != IMAGE}
    skipped = {k: v for k, v in evidence.skipped.items() if k != IMAGE}
    if record is None:
        skipped[IMAGE] = "unsupported"
    else:
        signals[IMAGE] = record
    return dataclasses.replace(evidence, signals=signals, skipped=skipped, contexts={})


def test_the_fixture_is_the_record_w2_writes_without_a_context() -> None:
    record = _sdk_record()
    assert (record.id, record.v, record.ok) == (IMAGE, 1, True)
    assert record.raw["contextType"] is None
    variants = record.raw["variants"]
    assert [v["name"] for v in variants] == [
        "blend-triangles",
        "thumbmark",
        "thumbmark",
        "thumbmark",
    ]
    for variant in variants:
        assert variant["rgbaSha256"] is None
        assert variant["error"] == {"name": "Error", "message": "WebGL is not available"}


def test_thumbmarkjs_reads_it_as_the_library_did_in_that_browser() -> None:
    # The Firefox vector was recorded in a container without GL, where ThumbmarkJS itself
    # returned {webgl: 'unsupported'}; the reference collector wrote a skip there. With the SDK's
    # record instead, the adapter still gives the thumbmark the library computed.
    evidence, expected = load_golden("firefox")
    assert evidence.skipped.get(IMAGE) == "unsupported"
    result = ThumbmarkJS().compute(_with(evidence, _sdk_record()))
    assert result.components["webgl"] == UNSUPPORTED
    assert result.value == expected["thumbmarkjs"]["thumbmark"]


@pytest.mark.parametrize("engine", ENGINES)
def test_both_records_of_a_browser_without_webgl_give_the_same_report(engine: str) -> None:
    evidence = complete(load_golden(engine)[0])
    skipped = adapters_report(_with(evidence, None))
    no_context = adapters_report(_with(evidence, _sdk_record()))
    assert no_context == skipped
    entries = {entry["id"]: entry for entry in no_context}
    assert entries["thumbmarkjs-v1"]["components"]["webgl"] == UNSUPPORTED
    model = entries["fingerprint-pro-model-v1"]
    assert model["components"]["Canvas WebGL Image"] == {"$js": "undefined"}
    if engine != "firefox":  # whose vector has no WebGL parameters, a gap of their own
        assert model["value"] is not None
        assert entries["thumbmarkjs-v1"]["value"] is not None


@pytest.mark.parametrize(
    "value",
    [ABSENT, "webgl2", "", 0, False, {"$js": "undefined"}, ["webgl"]],
    ids=["absent", "webgl2", "empty", "zero", "false", "undefined", "list"],
)
def test_a_record_without_a_known_context_type_is_malformed(value: Any) -> None:
    # The raw version stayed 1 when contextType was added, so an older record (W2's collector
    # before nunchi-dev/nunchi#29 cc9abb7) cannot be told apart by its version: neither adapter
    # guesses whether its images exist.
    evidence = complete(load_golden("chromium")[0])
    raw = copy.deepcopy(evidence.signals[IMAGE].raw)
    if value is ABSENT:
        del raw["contextType"]
    else:
        raw["contextType"] = value
    changed = evidence.replace(raw={IMAGE: raw})
    for adapter, component in (
        (ThumbmarkJS(), "webgl"),
        (FingerprintProModel(), "Canvas WebGL Image"),
    ):
        result = adapter.compute(changed)
        assert result.value is None, adapter.id
        assert result.missing == (Missing(IMAGE, "malformed", "contextType", component),)
    for adapter in ADAPTERS:
        if adapter.id not in ("thumbmarkjs-v1", "fingerprint-pro-model-v1"):
            assert adapter.compute(changed) == adapter.compute(evidence), adapter.id


def test_the_error_text_decides_nothing() -> None:
    # What W2 writes when the scene's context was created and ThumbmarkJS's was not: the same
    # error text as without WebGL, under contextType "webgl". Only contextType says a browser has
    # no context, so the runs without an image are a gap, not a guess at the library's output.
    evidence = complete(load_golden("chromium")[0])
    raw = copy.deepcopy(evidence.signals[IMAGE].raw)
    error = {"name": "Error", "message": "WebGL is not available"}
    for variant in raw["variants"]:
        variant.update(rgbaSha256=None, error=error)
    result = ThumbmarkJS().compute(evidence.replace(raw={IMAGE: raw}))
    assert result.value is None
    assert "webgl" not in result.components
    assert {(m.signal, m.component) for m in result.missing} == {(IMAGE, "webgl")}
