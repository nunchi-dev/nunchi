"""A raw value of an unexpected shape is a gap (``malformed``), never a failed report.

Raw objects come from the client and nothing upstream checks their shape. The cases below are
the ones review round 1 reproduced (adapters-1), plus a value beyond the range of a double and a
broken ``$js`` tag.
"""

from __future__ import annotations

import copy
import json
from collections.abc import Callable
from typing import Any

import pytest
from adapter_inputs import complete

from nunchi_analysis.adapters.base import AdapterResult
from nunchi_analysis.adapters.clientjs import ClientJS
from nunchi_analysis.adapters.evidence import RawEvidence, Reader
from nunchi_analysis.adapters.fingerprintjs import FingerprintJS
from nunchi_analysis.adapters.registry import ADAPTERS
from nunchi_analysis.adapters.report import adapters_document, adapters_report, report_reason
from nunchi_analysis.adapters.thumbmark import TIMEOUT_INSTANCE, ThumbmarkJS

Chromium = tuple[RawEvidence, dict[str, Any]]


def _mutated(evidence: RawEvidence, signal_id: str, mutate: Callable[[Any], Any]) -> RawEvidence:
    raw = copy.deepcopy(evidence.signals[signal_id].raw)
    mutate(raw)
    return evidence.replace(raw={signal_id: raw})


def _fpjs_text(raw: dict[str, Any]) -> dict[str, Any]:
    return next(v for v in raw["variants"] if v["name"] == "fpjs-text")


MUTATIONS: dict[str, tuple[str, Callable[[Any], Any], str | None]] = {
    # name: (signal, mutation, the field the FingerprintJS gap names)
    "font removed": (
        "render.fonts",
        lambda raw: raw["probeSets"]["fpjs-52"]["fonts"].pop("Calibri"),
        "probeSets.fpjs-52",
    ),
    "vendor null": ("env.navigator", lambda raw: raw.update(vendor=None), "vendor"),
    "no reencodeStable": (
        "render.canvas2d",
        lambda raw: _fpjs_text(raw).pop("reencodeStable"),
        "variants[fpjs-text]",
    ),
    "beyond a double": (
        "env.hardware",
        lambda raw: raw.update(hardwareConcurrency=10**400),
        "hardwareConcurrency",
    ),
    "broken tag": (
        "env.screen",
        lambda raw: raw.update(colorDepth={"$js": "number", "v": "many"}),
        "colorDepth",
    ),
}


@pytest.mark.parametrize("case", MUTATIONS)
def test_a_malformed_field_is_a_gap_of_the_adapters_that_read_it(
    case: str, chromium: Chromium
) -> None:
    signal, mutate, field = MUTATIONS[case]
    evidence = _mutated(complete(chromium[0]), signal, mutate)
    entries = adapters_report(evidence)  # must not raise
    assert [e["id"] for e in entries] == [adapter.id for adapter in ADAPTERS]
    json.dumps(entries)
    adapters_document(evidence, suite="derive-v1", session_id="s_malformed")
    fpjs = FingerprintJS().compute(evidence)
    assert fpjs.value is None
    assert (signal, "malformed", field) in {(m.signal, m.reason, m.field) for m in fpjs.missing}
    for entry in entries:
        gaps = [m for m in entry["missing"] if m["detail"] == "malformed"]
        assert all(m["signal"] == signal and m["reason"] == "error" for m in gaps), entry["id"]
        if gaps:
            assert entry["value"] is None


def test_an_integer_beyond_2_53_rounds_to_a_double_as_in_w5(chromium: Chromium) -> None:
    evidence = _mutated(
        complete(chromium[0]),
        "env.hardware",
        lambda raw: raw.update(hardwareConcurrency=10**20 + 1),
    )
    entries = {e["id"]: e for e in adapters_report(evidence)}
    for model in ("fingerprint-pro-model-v1", "signifyd-model-v1", "sift-science-model-v1"):
        assert entries[model]["value"] is not None, model
    assert entries["fingerprintjs-v1"]["value"] is not None
    # In JavaScript the JSON number is already that double, so FingerprintJS keeps 1e20.
    assert entries["fingerprintjs-v1"]["components"]["hardwareConcurrency"] == float(10**20 + 1)


def test_null_plugin_entries_follow_each_library(chromium: Chromium) -> None:
    # The W9 contract writes a falsy navigator.plugins entry as null.
    plugin = {"name": "PDF Viewer", "filename": "internal-pdf-viewer", "description": "Portable "
              "Document Format", "mimeTypes": [{"type": "application/pdf", "suffixes": "pdf",
              "description": "Portable Document Format"}]}  # fmt: skip
    clean = _mutated(chromium[0], "env.navigator", lambda raw: raw.update(plugins=[plugin]))
    nulls = _mutated(chromium[0], "env.navigator", lambda raw: raw.update(plugins=[plugin, None]))
    # FingerprintJS skips falsy entries.
    fpjs_clean, fpjs_nulls = FingerprintJS().compute(clean), FingerprintJS().compute(nulls)
    assert fpjs_nulls.value == fpjs_clean.value is not None
    # ThumbmarkJS throws inside the component and keeps its timeoutInstance.
    thumbmark = ThumbmarkJS().compute(nulls)
    assert thumbmark.value is not None
    assert thumbmark.components["plugins"] == TIMEOUT_INSTANCE
    # ClientJS reads navigator.plugins[i].name unguarded: it computes no fingerprint.
    clientjs = ClientJS().compute(nulls)
    assert clientjs.value is None
    assert {(m.signal, m.reason, m.field) for m in clientjs.missing} == {
        ("env.navigator", "malformed", "plugins")
    }


def test_an_error_before_any_read_is_not_blamed_on_the_evidence() -> None:
    with pytest.raises(KeyError):
        Reader(RawEvidence()).malformed(KeyError("not from raw evidence"))


def test_the_report_maps_malformed_to_error() -> None:
    assert report_reason("malformed") == "error"
    result = ClientJS().compute(RawEvidence())
    assert isinstance(result, AdapterResult)
