"""Fidelity-B measurement-set models: traceable to the published lists, labelled, sensitive."""

from __future__ import annotations

from typing import Any

import pytest
from adapter_inputs import complete, with_raw

from nunchi_analysis.adapters.base import Fidelity
from nunchi_analysis.adapters.evidence import RawEvidence
from nunchi_analysis.adapters.normalize import canonical_json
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
    assert result.value is not None and len(result.value) == 64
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
        "fingerprint-pro-model-ccs26",
        "signifyd-model-ccs26",
        "akamai-model-ccs26",
        "sift-science-model-www26",
    }
    window = with_raw(evidence, "env.screen", innerWidth=1111, outerWidth=1200)
    assert {m.id: m.compute(window).value for m in VENDOR_MODELS} == before


def test_missing_header_capture_blocks_only_models_that_use_it(chromium: Chromium) -> None:
    evidence = complete(chromium[0]).replace(drop=["net.http.headers"])
    results = {m.id: m.compute(evidence) for m in VENDOR_MODELS}
    for model_id in ("fingerprint-pro-model-ccs26", "signifyd-model-ccs26", "akamai-model-ccs26"):
        assert results[model_id].value is None
        assert {m.signal for m in results[model_id].missing} == {"net.http.headers"}
        assert {m.component for m in results[model_id].missing} == {"Accept-Language"}
    assert results["human-security-model-www26"].value is not None
    assert results["sift-science-model-www26"].value is not None


def test_canonical_json_is_stable_and_lossless() -> None:
    assert canonical_json({"b": 1.0, "a": [float("nan"), -0.0]}) == (
        '{"a":[{"$js":"number","v":"NaN"},{"$js":"number","v":"-0"}],"b":1}'
    )
