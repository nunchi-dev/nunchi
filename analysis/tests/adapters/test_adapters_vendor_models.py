"""Fidelity-B measurement-set models: traceable to the published lists, labelled, sensitive."""

from __future__ import annotations

import copy
import hashlib
from typing import Any

import pytest
from adapter_inputs import complete, with_raw

from nunchi_analysis.adapters.base import Fidelity
from nunchi_analysis.adapters.evidence import RawEvidence
from nunchi_analysis.adapters.jsvalue import UNDEFINED, encode_js
from nunchi_analysis.adapters.normalize import canonical_json, digest
from nunchi_analysis.adapters.vendor_models import (
    UPPER_BOUND_NOTE,
    VENDOR_MODELS,
    AkamaiModel,
    FingerprintProModel,
    HumanSecurityModel,
    MeasurementSetModel,
    SiftScienceModel,
    SignifydModel,
)
from nunchi_analysis.contract import SIGNALS

Chromium = tuple[RawEvidence, dict[str, Any]]
NO_OSCPU = {"OS/CPU String"}  # navigator.oscpu exists in Firefox only: undefined in Chromium


@pytest.mark.parametrize("model", VENDOR_MODELS, ids=lambda m: m.id)
def test_every_published_measurement_is_mapped_or_omitted(model: MeasurementSetModel) -> None:
    covered = [name for m in model.measurements for name in m.published]
    covered += [name for omitted in model.omitted for name in omitted.names]
    assert len(covered) == len(set(covered)), "a published measurement is covered twice"
    assert sorted(covered) == sorted(model.published)
    assert all(o.reason for o in model.omitted)
    assert {r.signal for r in model.requires} <= set(SIGNALS)


def test_published_list_sizes_match_the_sources() -> None:
    assert len(FingerprintProModel.published) == 82
    assert len(SignifydModel.published) == 82
    assert len(AkamaiModel.published) == 16
    assert len(HumanSecurityModel.published) == 27
    assert len(SiftScienceModel.published) == 31


@pytest.mark.parametrize("model", VENDOR_MODELS, ids=lambda m: m.id)
def test_models_hash_complete_evidence_and_say_they_are_upper_bounds(
    model: MeasurementSetModel, chromium: Chromium
) -> None:
    evidence = complete(chromium[0])
    result = model.compute(evidence)
    assert result.missing == ()
    assert result.fidelity is Fidelity.MEASUREMENT_SET
    assert result.value is not None and len(result.value) == 32
    assert result.value == digest(model.id, encode_js(result.components))
    assert result.value == model.compute(evidence).value
    assert UPPER_BOUND_NOTE in result.notes
    assert any(note.startswith("source: ") for note in result.notes)
    assert set(result.components) == {m.name for m in model.measurements}


def test_values_change_only_with_measured_attributes(chromium: Chromium) -> None:
    evidence = complete(chromium[0])
    before = {m.id: m.compute(evidence).value for m in VENDOR_MODELS}
    cores = with_raw(evidence, "env.hardware", hardwareConcurrency=6)
    after = {m.id: m.compute(cores).value for m in VENDOR_MODELS}
    changed = {k for k in before if before[k] != after[k]}
    assert changed == {
        "fingerprint-pro-model-v1",
        "signifyd-model-v1",
        "akamai-bot-manager-model-v1",
        "sift-science-model-v1",
    }
    window = with_raw(evidence, "env.screen", innerWidth=1111, outerWidth=1200)
    assert {m.id: m.compute(window).value for m in VENDOR_MODELS} == before


def test_missing_header_capture_blocks_only_models_that_use_it(chromium: Chromium) -> None:
    evidence = complete(chromium[0]).replace(drop=["net.http.headers"])
    results = {m.id: m.compute(evidence) for m in VENDOR_MODELS}
    for model_id in (
        "fingerprint-pro-model-v1",
        "signifyd-model-v1",
        "akamai-bot-manager-model-v1",
    ):
        assert results[model_id].value is None
        assert {m.signal for m in results[model_id].missing} == {"net.http.headers"}
        assert {m.component for m in results[model_id].missing} == {"Accept-Language"}
    assert results["human-security-model-v1"].value is not None
    assert results["sift-science-model-v1"].value is not None


def test_unsupported_features_are_measurements_and_other_skips_are_gaps(
    chromium: Chromium,
) -> None:
    evidence = complete(chromium[0])
    no_webgpu = evidence.replace(skip={"render.webgpu": "unsupported"})
    webgpu = {
        m.name
        for m in FingerprintProModel.measurements
        if any(r.signal == "render.webgpu" for r in m.requires)
    }
    result = FingerprintProModel().compute(no_webgpu)
    assert result.missing == ()
    assert result.value is not None
    assert result.value != FingerprintProModel().compute(evidence).value
    assert {name for name, v in result.components.items() if v is UNDEFINED} == webgpu | NO_OSCPU
    assert encode_js(result.components["WebGPU Fallback Adapter"]) == {"$js": "undefined"}
    no_consent = evidence.replace(skip={"render.webgpu": "consent"})
    gap = FingerprintProModel().compute(no_consent)
    assert gap.value is None
    assert {(m.signal, m.reason) for m in gap.missing} == {("render.webgpu", "skipped:consent")}
    assert {m.component for m in gap.missing} == webgpu


def test_canonical_form_matches_w5_and_keeps_javascript_values() -> None:
    value = {"b": 1.0, "a": [float("nan"), -0.0], "\u00e9": 0.1}
    encoded = encode_js(value)
    assert canonical_json(encoded) == (
        '{"a":[{"$js":"number","v":"NaN"},{"$js":"number","v":"-0"}],"b":1,"\u00e9":0.1}'
    )
    expected = hashlib.sha256(b"x-v1\x00" + canonical_json(encoded).encode()).hexdigest()[:32]
    assert digest("x-v1", encoded) == expected
    with pytest.raises(ValueError):
        canonical_json(float("nan"))
    with pytest.raises(TypeError):
        canonical_json({1: "not a string key"})


# -- review round 4 ------------------------------------------------------------------------------

WEBGPU = "render.webgpu"


def _default_adapter(evidence: RawEvidence, **changes: Any) -> RawEvidence:
    raw = copy.deepcopy(evidence.signals[WEBGPU].raw)
    raw["adapters"][0].update(changes)
    return evidence.replace(raw={WEBGPU: raw})


def test_webgpu_is_read_from_the_default_adapter_request(chromium: Chromium) -> None:
    # adapters-r4-1: W2's collector keeps isFallbackAdapter, features and limits per adapter
    # request (registry R8), and the vendors call requestAdapter() with no options: the default
    # request's entry.
    evidence = complete(chromium[0])
    raw = evidence.signals[WEBGPU].raw
    assert "adapters" in raw and "limits" not in raw
    for model in (FingerprintProModel(), SignifydModel()):
        result = model.compute(evidence)
        assert (result.missing, result.value is not None) == ((), True), model.id
        assert result.components["WebGPU Fallback Adapter"] is False, model.id
        assert result.components["WebGPU Missing Features"] == raw["adapters"][0]["features"]
    assert SignifydModel().compute(evidence).value == "7607c6a97787e40ee0d525a457c7fa3d"


def test_no_webgpu_adapter_is_a_state_and_a_failed_request_a_gap(chromium: Chromium) -> None:
    evidence = complete(chromium[0])
    webgpu = {
        m.name
        for m in FingerprintProModel.measurements
        if any(r.signal == WEBGPU for r in m.requires)
    }
    nothing = {"info": None, "isFallbackAdapter": None, "features": None, "limits": None}
    no_adapter = FingerprintProModel().compute(_default_adapter(evidence, **nothing, error=None))
    assert (no_adapter.missing, no_adapter.value is not None) == ((), True)
    assert {
        name for name, v in no_adapter.components.items() if v is UNDEFINED
    } == webgpu | NO_OSCPU
    unsupported = FingerprintProModel().compute(evidence.replace(skip={WEBGPU: "unsupported"}))
    assert no_adapter.value == unsupported.value  # requestAdapter() null reads like no WebGPU
    timeout = {"name": "TimeoutError", "message": "requestAdapter did not settle"}
    failed = FingerprintProModel().compute(_default_adapter(evidence, **nothing, error=timeout))
    assert failed.value is None
    assert {(m.signal, m.reason, m.field) for m in failed.missing} == {
        (WEBGPU, "failed:TimeoutError", "adapters[default]")
    }
    other = SignifydModel().compute(_default_adapter(evidence, request="low-power"))
    assert {(m.signal, m.reason, m.field) for m in other.missing} == {
        (WEBGPU, "variant-missing", "adapters[default]")
    }


def test_an_adapter_without_readable_info_keeps_its_features_and_limits(chromium: Chromium) -> None:
    # adapters-r5-1: W2 writes info null also for an adapter whose GPUAdapter.info is missing
    # (Chrome before 127 had requestAdapterInfo() instead) or hidden, and still records its
    # features and limits. Only all four members null mean no adapter.
    evidence = complete(chromium[0])
    webgpu = {
        m.name
        for m in FingerprintProModel.measurements
        if any(r.signal == WEBGPU for r in m.requires)
    }
    for model in (FingerprintProModel(), SignifydModel()):
        result = model.compute(_default_adapter(evidence, info=None))
        assert (result.missing, result.value) == ((), model.compute(evidence).value), model.id
        assert not [name for name in webgpu if result.components.get(name) is UNDEFINED], model.id
    hidden = FingerprintProModel().compute(
        _default_adapter(evidence, info=None, isFallbackAdapter=None)
    )
    assert hidden.components["WebGPU Fallback Adapter"] is None
    assert (
        hidden.components["WebGPU Missing Features"]
        == (evidence.signals[WEBGPU].raw["adapters"][0]["features"])
    )


def test_eme_enabled_is_omitted_so_no_consent_decides_the_model(chromium: Chromium) -> None:
    # adapters-r4-3: media.eme is T3 behind the encrypted-media consent, so reading it gave no
    # model value to every visitor without that consent. The measurement is omitted, with why.
    evidence = complete(chromium[0])
    model = FingerprintProModel()
    assert "EME Enabled" not in {m.name for m in model.measurements}
    assert any("EME Enabled" in o.names and "T3" in o.reason for o in model.omitted)
    assert all(r.signal != "media.eme" for r in model.requires)
    skipped = model.compute(evidence.replace(skip={"media.eme": "consent"}))
    assert skipped.value == model.compute(evidence).value is not None
