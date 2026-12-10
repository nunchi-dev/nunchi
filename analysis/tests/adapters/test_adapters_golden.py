"""Fidelity-A adapters reproduce the real libraries bit-for-bit.

Each golden vector was recorded in one page of a pinned browser (see golden/README.md): the raw
signals in the proposed raw shapes, and what FingerprintJS 5.3.0, ThumbmarkJS 1.13.0 and
ClientJS 0.2.1 returned in that same page.
"""

from __future__ import annotations

import hashlib
from typing import Any

from nunchi_analysis.adapters.clientjs import ClientJS
from nunchi_analysis.adapters.evidence import RawEvidence
from nunchi_analysis.adapters.fingerprintjs import FingerprintJS
from nunchi_analysis.adapters.jsvalue import JsError, json_stringify
from nunchi_analysis.adapters.thumbmark import ThumbmarkJS, stable_stringify

Golden = tuple[str, RawEvidence, dict[str, Any]]


def _fpjs_view(value: Any, expected: dict[str, Any]) -> dict[str, Any]:
    if isinstance(value, JsError):
        return {"error": value.name}
    text = json_stringify(value)
    if text is None:
        return {"undefined": True}
    if "jsonSha256" in expected:
        return {
            "jsonSha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "jsonLength": len(text.encode("utf-16-le")) // 2,
        }
    return {"json": text}


def test_fingerprintjs_matches_library(golden: Golden) -> None:
    engine, evidence, expected = golden
    want = expected["fingerprintjs"]
    result = FingerprintJS().compute(evidence)
    assert result.missing == ()
    for name, component in want["components"].items():
        if "error" in component:
            assert isinstance(result.components[name], JsError), name
        else:
            assert _fpjs_view(result.components[name], component) == component, (engine, name)
    assert set(result.components) == set(want["components"])
    assert result.value == want["visitorId"]


def test_thumbmarkjs_matches_library(golden: Golden) -> None:
    engine, evidence, expected = golden
    want = expected["thumbmarkjs"]
    result = ThumbmarkJS().compute(evidence)
    assert result.missing == ()
    assert stable_stringify(result.components) == want["stringified"], engine
    assert result.value == want["thumbmark"]


def test_clientjs_matches_library(golden: Golden) -> None:
    engine, evidence, expected = golden
    want = expected["clientjs"]
    result = ClientJS().compute(evidence)
    assert result.missing == ()
    parts = dict(want["parts"])
    canvas_digest = parts.pop("canvasPrintSha256")
    for name, value in parts.items():
        text = ("true" if value else "false") if isinstance(value, bool) else value
        assert result.components[name] == text, (engine, name)
    digest = hashlib.sha256(result.components["canvasPrint"].encode()).hexdigest()
    assert digest == canvas_digest
    assert result.value == str(want["fingerprint"])


def test_adapters_read_only_declared_signals(golden: Golden) -> None:
    """Dropping every signal an adapter does not declare must not change its value."""
    _, evidence, expected = golden
    cases = (
        (FingerprintJS(), expected["fingerprintjs"]["visitorId"]),
        (ThumbmarkJS(), expected["thumbmarkjs"]["thumbmark"]),
        (ClientJS(), str(expected["clientjs"]["fingerprint"])),
    )
    for adapter, value in cases:
        declared = {r.signal for r in adapter.requires}
        restricted = evidence.replace(drop=[s for s in evidence.signals if s not in declared])
        assert adapter.compute(restricted).value == value, adapter.id
