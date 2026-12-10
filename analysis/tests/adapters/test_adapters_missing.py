"""When inputs are absent, adapters return ``value=None`` and say exactly what is missing."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from nunchi_analysis.adapters.base import ComponentAdapter, Missing
from nunchi_analysis.adapters.clientjs import ClientJS
from nunchi_analysis.adapters.evidence import RawEvidence, SignalRecord
from nunchi_analysis.adapters.fingerprintjs import FingerprintJS
from nunchi_analysis.adapters.thumbmark import ThumbmarkJS, exclusions

Chromium = tuple[RawEvidence, dict[str, Any]]
GOLDEN = Path(__file__).parent / "fixtures" / "golden"
EXACT = (FingerprintJS(), ThumbmarkJS(), ClientJS())


def _reasons(missing: tuple[Missing, ...]) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for item in missing:
        out.setdefault(item.signal, set()).add(item.reason)
    return out


@pytest.mark.parametrize("adapter", EXACT, ids=lambda a: a.id)
def test_empty_evidence_lists_every_required_signal(adapter: ComponentAdapter) -> None:
    result = adapter.compute(RawEvidence())
    assert result.value is None
    assert result.components == {}
    required = {r.signal for r in adapter.requires}
    reasons = _reasons(result.missing)
    assert set(reasons) <= required
    assert all(r == {"not-collected"} for r in reasons.values())
    # Every component reports its own gap (ThumbmarkJS's stabilization step reports one too).
    reporting = {m.component for m in result.missing} - {"stabilization"}
    assert reporting == {c.name for c in adapter.components}


def test_one_missing_signal_keeps_the_other_components(chromium: Chromium) -> None:
    evidence, _ = chromium
    result = FingerprintJS().compute(evidence.replace(drop=["render.canvas2d"]))
    assert result.value is None
    assert result.missing == (Missing("render.canvas2d", "not-collected", component="canvas"),)
    assert "canvas" not in result.components
    assert result.components["timezone"] == "UTC"
    assert len(result.components) == 41


def test_skip_reasons_and_failures_are_reported(chromium: Chromium) -> None:
    evidence, _ = chromium
    skipped = evidence.replace(skip={"env.uach": "consent"})
    assert _reasons(FingerprintJS().compute(skipped).missing) == {"env.uach": {"skipped:consent"}}
    failed = RawEvidence(
        signals={
            **evidence.signals,
            "engine.math": SignalRecord(id="engine.math", ok=False, err_name="TimeoutError"),
        },
        skipped=evidence.skipped,
        blobs=evidence.blobs,
    )
    result = ThumbmarkJS().compute(failed)
    assert result.value is None
    assert _reasons(result.missing) == {"engine.math": {"failed:TimeoutError"}}
    assert {m.component for m in result.missing} == {"hardware", "math"}


def test_missing_fields_and_blobs_are_named(chromium: Chromium) -> None:
    evidence, _ = chromium
    screen = dict(evidence.signals["env.screen"].raw)
    del screen["availTop"], screen["deviceXDPI"]
    result = ClientJS().compute(evidence.replace(raw={"env.screen": screen}))
    assert result.value is None
    assert result.missing == (
        Missing("env.screen", "field-missing", field="deviceXDPI", component="screenPrint"),
    )
    fpjs = FingerprintJS().compute(evidence.replace(raw={"env.screen": screen}))
    assert Missing("env.screen", "field-missing", "availTop", "screenFrame") in fpjs.missing

    no_blobs = RawEvidence(signals=evidence.signals, skipped=evidence.skipped)
    gaps = _reasons(ThumbmarkJS().compute(no_blobs).missing)
    assert gaps == {
        "audio.offline.variants": {"blob-missing"},
        "render.canvas2d": {"blob-missing"},
        "render.webgl-image": {"blob-missing"},
    }


def test_unsupported_features_are_values_not_gaps(chromium: Chromium) -> None:
    """A browser that lacks an API gives the library's own fallback value."""
    evidence, _ = chromium
    unsupported = evidence.replace(
        skip={
            "render.canvas2d": "unsupported",
            "audio.offline.compressor": "unsupported",
            "audio.speech-voices": "unsupported",
            "media.sdp": "unsupported",
        }
    )
    fpjs = FingerprintJS().compute(unsupported)
    assert fpjs.missing == ()
    assert fpjs.components["canvas"] == {
        "winding": False,
        "geometry": "unsupported",
        "text": "unsupported",
    }
    assert fpjs.components["audio"] == -2
    thumbmark = ThumbmarkJS().compute(
        unsupported.replace(skip={"audio.offline.variants": "unsupported"})
    )
    assert thumbmark.missing == ()
    assert "canvas" not in thumbmark.components and "audio" not in thumbmark.components
    assert thumbmark.components["speech"] == {
        "supported": False,
        "error": "Speech Synthesis API not supported",
    }
    assert thumbmark.components["webrtc"] == {"supported": False, "error": "WebRTC not supported"}


@pytest.mark.parametrize(
    ("engine", "signal"),
    [
        ("firefox", "render.fonts"),  # Firefox: canvas, fonts and speech are dropped
        ("firefox", "audio.speech-voices"),
        ("firefox", "render.canvas2d"),
        ("webkit", "audio.offline.variants"),  # Safari: audio and (17+) canvas are dropped
        ("webkit", "env.auth-payment"),  # Safari: system.applePayVersion is dropped
    ],
)
def test_thumbmark_ignores_inputs_its_stabilization_drops(engine: str, signal: str) -> None:
    evidence = RawEvidence.from_directory(GOLDEN / engine)
    expected = json.loads((GOLDEN / engine / "expected.json").read_text(encoding="utf-8"))
    result = ThumbmarkJS().compute(evidence.replace(drop=[signal]))
    assert result.missing == ()
    assert result.value == expected["thumbmarkjs"]["thumbmark"]


def test_a_huge_browser_version_compares_as_in_javascript() -> None:
    # parseInt of a 5000-digit major is Infinity in JavaScript: safari>=17 drops canvas.
    excluded = exclusions({"name": "Safari", "version": "9" * 5000 + ".1"})
    assert "canvas" in excluded
    assert "canvas" not in exclusions({"name": "Safari", "version": "16.4"})
    # parseInt(_, 10) reads ASCII digits only: Arabic-Indic 17 is NaN, which no rule exceeds.
    assert "canvas" not in exclusions({"name": "Safari", "version": chr(0x661) + chr(0x667)})


def test_thumbmark_still_needs_inputs_it_keeps(chromium: Chromium) -> None:
    result = ThumbmarkJS().compute(chromium[0].replace(drop=["render.fonts"]))
    assert result.value is None
    assert {m.signal for m in result.missing} == {"render.fonts"}


def test_result_serializes_to_json(chromium: Chromium) -> None:
    evidence, _ = chromium
    view = FingerprintJS().compute(evidence.replace(drop=["env.uach"])).to_dict()
    assert view["value"] is None
    assert view["fidelity"] == "A"
    assert view["missing"] == [
        {"signal": "env.uach", "reason": "not-collected", "component": "userAgentData"}
    ]
    assert view["components"]["osCpu"] is None


@pytest.mark.parametrize(
    ("offset", "expected"),
    [(-540, "+09"), (300, "-05"), (0, "+00"), (-330, "+.5"), (210, "-.5"), (-765, "+75")],
)
def test_clientjs_time_zone_keeps_the_library_quirks(
    chromium: Chromium, offset: int, expected: str
) -> None:
    evidence, _ = chromium
    intl = dict(evidence.signals["env.intl"].raw, timezoneOffsetNow=offset)
    result = ClientJS().compute(evidence.replace(raw={"env.intl": intl}))
    assert result.components["timeZone"] == expected


def _with_user_agent(evidence: RawEvidence, user_agent: Any) -> RawEvidence:
    navigator = dict(evidence.signals["env.navigator"].raw, userAgent=user_agent)
    return evidence.replace(raw={"env.navigator": navigator})


@pytest.mark.parametrize(
    ("engine", "expected"),
    [("chromium", "3146900187"), ("firefox", "1847373767"), ("webkit", "206851186")],
)
def test_clientjs_reads_an_absent_user_agent_as_empty(engine: str, expected: str) -> None:
    """``new UAParser()`` falls back to ``''`` for a falsy ``navigator.userAgent``; the SDK writes
    ``null`` when the property is absent."""
    evidence = RawEvidence.from_directory(GOLDEN / engine)
    for user_agent in (None, {"$js": "undefined"}, "", 0, False):
        result = ClientJS().compute(_with_user_agent(evidence, user_agent))
        assert (result.value, result.missing) == (expected, ())
        assert result.components["userAgent"] == ""


def test_clientjs_cuts_long_user_agents_as_ua_parser_does(chromium: Chromium) -> None:
    """``setUA`` trims JavaScript whitespace and cuts at 255 UTF-16 code units, which can split
    a surrogate pair; a truthy non-string reads as ``String(value)`` (checked against V8)."""
    evidence, _ = chromium
    emoji = chr(0x1F600)
    cases = [
        (  # U+FEFF is JavaScript whitespace; the cut keeps half of the emoji
            chr(0xFEFF) + "Mozilla/5.0 " + "x" * 242 + emoji + "tail" + chr(0x85),
            "Mozilla/5.0 " + "x" * 242 + chr(0xD83D),
        ),
        (chr(0x1C) + "x" * 254 + chr(0x85), chr(0x1C) + "x" * 254),  # Python would strip both
        ("  Mozilla  ", "  Mozilla  "),  # 255 code units or fewer: kept as it is
        (5, "5"),
    ]
    for user_agent, expected in cases:
        result = ClientJS().compute(_with_user_agent(evidence, user_agent))
        assert result.components["userAgent"] == expected
        assert result.missing == ()
