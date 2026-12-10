"""render.webgl-params and render.webgl-image of a browser that has the WebGL interface and creates
no context.

W2's SDK records that browser (headless Firefox on Linux without GL, ``webgl.disabled``,
Chromium's ``--disable-3d-apis``) as successful signals with ``contextType: null``; every image
variant carries the error and no image, where a browser without the interface is skipped as
``unsupported`` (review sdk-render-r3-1). No context is a known state, not a gap (adapters-w9-5):
each reader gives what its library or model gives without one. ThumbmarkJS's ``getWebGL`` returns
``{webgl: 'unsupported'}``, FingerprintJS's WebGL sources -1, and the models record ``undefined``,
as for a feature the browser lacks. ``fixtures/sdk/render.webgl-*.no-context.json`` are the
records W2's collectors write (``golden/capture_sdk_webgl.mjs``).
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
from nunchi_analysis.adapters.fingerprintjs import FingerprintJS
from nunchi_analysis.adapters.jsvalue import UNDEFINED
from nunchi_analysis.adapters.matching import observe
from nunchi_analysis.adapters.registry import ADAPTERS
from nunchi_analysis.adapters.report import adapters_report
from nunchi_analysis.adapters.thumbmark import ThumbmarkJS
from nunchi_analysis.adapters.vendor_models import FingerprintProModel
from nunchi_analysis.contract import SignalResult

IMAGE, PARAMS = "render.webgl-image", "render.webgl-params"
SDK = Path(__file__).parent / "fixtures" / "sdk"
UNSUPPORTED = {"webgl": "unsupported"}
ABSENT = object()
CONTEXT_TYPES = [ABSENT, "webgl2", "", 0, False, {"$js": "undefined"}, ["webgl"]]
CONTEXT_TYPE_IDS = ["absent", "webgl2", "empty", "zero", "false", "undefined", "list"]
MODELS = (
    "fingerprint-pro-model-v1",
    "signifyd-model-v1",
    "human-security-model-v1",
    "sift-science-model-v1",
    "fingerprint-pro-matching-v1",
)


def _sdk_record(signal: str = IMAGE) -> SignalRecord:
    captured = json.loads((SDK / f"{signal}.no-context.json").read_text(encoding="utf-8"))
    return SignalRecord.from_result(SignalResult.from_dict(captured["record"]))


def _without_context(evidence: RawEvidence) -> RawEvidence:
    """``evidence`` with W2's records of a browser that created no WebGL context."""
    signals = {**evidence.signals, PARAMS: _sdk_record(PARAMS), IMAGE: _sdk_record(IMAGE)}
    skipped = {k: v for k, v in evidence.skipped.items() if k not in (PARAMS, IMAGE)}
    return dataclasses.replace(evidence, signals=signals, skipped=skipped, contexts={})


def _readers(signal: str) -> set[str]:
    return {a.id for a in ADAPTERS if any(r.signal == signal for r in a.requires)}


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
    # returned {webgl: 'unsupported'}. The reference collector records what W2's SDK writes
    # there; with that record, the SDK's own (which also lists blend-triangles) or a skip, the
    # adapter gives the thumbmark the library computed.
    evidence, expected = load_golden("firefox")
    recorded = evidence.signals[IMAGE]
    assert recorded.raw["contextType"] is None
    assert {variant["name"] for variant in recorded.raw["variants"]} == {"thumbmark"}
    for record in (recorded, _sdk_record(), None):
        result = ThumbmarkJS().compute(_with(evidence, record))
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
    assert model["value"] is not None
    assert entries["thumbmarkjs-v1"]["value"] is not None


@pytest.mark.parametrize("value", CONTEXT_TYPES, ids=CONTEXT_TYPE_IDS)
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
    assert result.missing == (Missing(IMAGE, "failed:Error", "variants[thumbmark#0]", "webgl"),)


# -- render.webgl-params (adapters-w9-5) -----------------------------------------------------------


def test_the_params_fixture_is_the_record_w2_writes_without_a_context() -> None:
    record = _sdk_record(PARAMS)
    assert (record.id, record.v, record.ok) == (PARAMS, 1, True)
    assert record.raw == {
        "contextType": None,
        "error": None,
        "webgl2": None,
        "majorPerformanceCaveat": None,
    }


@pytest.mark.parametrize("engine", ENGINES)
def test_every_reader_gives_what_its_library_or_model_gives_without_a_context(engine: str) -> None:
    evidence = _without_context(complete(load_golden(engine)[0]))
    entries = {entry["id"]: entry for entry in adapters_report(evidence)}
    for entry in entries.values():
        assert entry["value"] is not None, entry["id"]
        assert not [m for m in entry["missing"] if m["signal"] in (PARAMS, IMAGE)], entry["id"]
    fingerprintjs = entries["fingerprintjs-v1"]["components"]
    assert (fingerprintjs["webGlBasics"], fingerprintjs["webGlExtensions"]) == (-1, -1)
    assert entries["thumbmarkjs-v1"]["components"]["hardware"]["videocard"] == "undefined"
    for model in (m for m in ADAPTERS if m.id in MODELS[:-1]):
        webgl = [m.name for m in model.measurements if any(r.signal == PARAMS for r in m.requires)]
        assert webgl, model.id
        for name in webgl:
            assert entries[model.id]["components"][name] == {"$js": "undefined"}, (model.id, name)
    attributes = observe(evidence)[0].attributes
    webgl_attributes = [name for name in attributes if name.startswith("webgl")]
    assert len(webgl_attributes) == 6
    assert all(attributes[name] is UNDEFINED for name in webgl_attributes)


def test_the_firefox_vector_without_a_context_gives_every_model_a_value() -> None:
    # Recorded in a container without GL: the reference collector wrote contextType null.
    evidence = complete(load_golden("firefox")[0])
    assert evidence.signals[PARAMS].raw == {"contextType": None}
    entries = {entry["id"]: entry for entry in adapters_report(evidence)}
    for model in MODELS:
        assert entries[model]["value"] is not None, model


@pytest.mark.parametrize("value", CONTEXT_TYPES, ids=CONTEXT_TYPE_IDS)
def test_a_params_record_without_a_known_context_type_is_malformed(value: Any) -> None:
    evidence = complete(load_golden("chromium")[0])
    raw = copy.deepcopy(evidence.signals[PARAMS].raw)
    if value is ABSENT:
        del raw["contextType"]
    else:
        raw["contextType"] = value
    changed = evidence.replace(raw={PARAMS: raw})
    readers = _readers(PARAMS)
    assert MODELS[0] in readers and "fingerprintjs-v1" in readers
    for adapter in ADAPTERS:
        result = adapter.compute(changed)
        if adapter.id not in readers:
            assert result == adapter.compute(evidence), adapter.id
            continue
        assert result.value is None, adapter.id
        assert result.missing
        assert {(m.signal, m.reason, m.field) for m in result.missing} == {
            (PARAMS, "malformed", "contextType")
        }, adapter.id


def test_no_webgl_interface_reads_like_no_webgl_context() -> None:
    # adapters-r4-5: without WebGLRenderingContext the SDK skips the WebGL signals as unsupported,
    # and the libraries give what they give without a context, as the Firefox vector records.
    evidence, expected = load_golden("firefox")
    unsupported = {"render.webgl-params": "unsupported", "render.webgl-image": "unsupported"}
    skipped = evidence.replace(skip=unsupported)
    fpjs, thumbmark = FingerprintJS().compute(skipped), ThumbmarkJS().compute(skipped)
    assert (fpjs.value, fpjs.missing) == (expected["fingerprintjs"]["visitorId"], ())
    assert (thumbmark.value, thumbmark.missing) == (expected["thumbmarkjs"]["thumbmark"], ())
    model = FingerprintProModel()
    assert model.compute(complete(skipped)).missing == ()
