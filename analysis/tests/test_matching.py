"""Visitor matching v0 on synthetic profiles (plan §5.5; WWW '26 table 3 as a scenario list)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from synthetic import (
    CHROME_WIN_UA,
    NETWORK_VALUES,
    NVIDIA_ANGLE,
    chrome_windows_session,
    evidence,
    firefox_webgl_raw,
    fonts_raw,
    server_records,
    signal,
)

from nunchi_analysis.matching import (
    MATCH_V0,
    Candidate,
    MatchProfile,
    ip_prefix,
    match,
    profile_from_evidence,
)

T0 = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)

BASE: dict[str, Any] = {
    "os": "windows",
    "browser": "chrome",
    "browserVersion": "143.0.0.0",
    "cpuArch": "x86",
    "colorDepth": 24,
    "pixelDepth": 24,
    "hardwareConcurrency": 8,
    "deviceMemory": 8.0,
    "maxTouchPoints": 0,
    "screenWidth": 1920,
    "screenHeight": 1080,
    "webglRenderer": NVIDIA_ANGLE,
    "canvas": "canvas-1",
    "fonts": frozenset({"Arial", "Segoe UI", "Malgun Gothic"}),
    "shaderPrecision": "precision-1",
    "timeZone": "Asia/Seoul",
    "languages": ("ko-KR", "ko", "en-US", "en"),
    "acceptLanguage": "ko-KR,ko;q=0.9,en-US;q=0.8",
    "webglExtensions": frozenset({"EXT_blend_minmax", "WEBGL_debug_renderer_info"}),
    "webglParameters": "parameters-1",
    "math": "math-1",
    "audio": "audio-1",
    "voices": frozenset({"Microsoft Heami - Korean (Korean)"}),
    "plugins": frozenset({"PDF Viewer"}),
    "availWidth": 1920,
    "availHeight": 1032,
    "availTop": 0,
    "outerWidth": 1920,
    "outerHeight": 1032,
    "screenX": 0,
    "userAgent": CHROME_WIN_UA,
    "platform": "Win32",
    "ipPrefix": "203.0.113.0/24",
    "ja4": "t13d1516h2_8daaf6152771_e5627efa2ab1",
}


def profile(private: bool = False, stored_id: str | None = None, **changes: Any) -> MatchProfile:
    return MatchProfile(
        attributes={**BASE, **changes}, stored_id=stored_id, observed_at=T0, private_mode=private
    )


def known(
    visitor_id: str = "v1", days_ago: float = 1, stored: str = "c1", **changes: Any
) -> Candidate:
    return Candidate(
        visitor_id=visitor_id,
        profile=MatchProfile(attributes={**BASE, **changes}),
        last_seen=T0 - timedelta(days=days_ago),
        stored_ids=frozenset({stored}),
    )


def test_identical_profiles_link_with_full_score() -> None:
    decision = match(profile(), [known()])
    assert (decision.decision, decision.visitor_id, decision.method) == ("link", "v1", "fuzzy")
    assert decision.score == 1.0
    assert decision.top_features()[0].attribute in {"timeZone", "languages"}


def test_stored_identifier_wins_and_flags_os_changes() -> None:
    changed = profile(stored_id="c1", os="macos", browser="safari", colorDepth=30, ipPrefix=None)
    decision = match(changed, [known()])
    assert (decision.decision, decision.method, decision.visitor_id) == ("link", "stored-id", "v1")
    assert decision.flags == ("spoof",)
    unknown = match(profile(stored_id="c9"), [known()])
    assert unknown.method == "fuzzy"


def test_canvas_fonts_and_shaders_are_tolerated_inside_the_same_slash_24() -> None:
    for name, value in (
        ("canvas", "canvas-2"),
        ("fonts", frozenset({"Arial"})),
        ("shaderPrecision", "p2"),
    ):
        assert match(profile(**{name: value}), [known()]).decision == "link", name


@pytest.mark.parametrize("name", ["canvas", "fonts", "shaderPrecision"])
def test_canvas_fonts_and_shaders_must_match_outside_the_slash_24(name: str) -> None:
    value = frozenset({"Arial"}) if name == "fonts" else "changed"
    decision = match(profile(ipPrefix="198.51.100.0/24", **{name: value}), [known()])
    assert decision.decision == "new"
    assert decision.rejected == {"v1": f"ip-context:{name}"}
    same = match(profile(ipPrefix="198.51.100.0/24"), [known()])
    assert same.decision == "link"


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("colorDepth", 30),
        ("hardwareConcurrency", 16),
        ("pixelDepth", 30),
        ("deviceMemory", 4.0),
        ("maxTouchPoints", 10),
        ("screenWidth", 2560),
        ("webglRenderer", "ANGLE (AMD, AMD Radeon RX 6800 XT Direct3D11, D3D11)"),
        ("cpuArch", "arm"),
        ("os", "linux"),
    ],
)
def test_hard_attributes_never_tolerate_changes(name: str, value: Any) -> None:
    decision = match(profile(**{name: value}), [known()])
    assert decision.decision == "new"
    assert decision.rejected == {"v1": f"hard:{name}"}


def test_private_mode_is_lenient_except_for_colour_depth_and_cores() -> None:
    renderer = "ANGLE (AMD, AMD Radeon RX 6800 XT Direct3D11, D3D11)"
    lenient = match(profile(private=True, webglRenderer=renderer, canvas="x", math="y"), [known()])
    assert lenient.decision == "link"
    assert match(profile(private=True, colorDepth=30), [known()]).decision == "new"
    assert match(profile(private=True, hardwareConcurrency=4), [known()]).decision == "new"
    assert match(profile(webglRenderer=renderer), [known()]).decision == "new"  # normal mode


def test_volatile_attributes_are_never_scored() -> None:
    volatile = profile(
        outerWidth=1280,
        outerHeight=700,
        availHeight=1040,
        availTop=8,
        screenX=300,
        userAgent=CHROME_WIN_UA.replace("143.0.0.0", "143.0.7499.40"),
    )
    decision = match(volatile, [known()])
    assert (decision.decision, decision.score) == ("link", 1.0)


def test_browser_versions_only_move_up() -> None:
    upgraded = match(profile(browserVersion="144.0.0.0"), [known()])
    assert upgraded.decision == "link" and upgraded.score < 1.0
    downgraded = match(profile(browserVersion="142.0.0.0"), [known()])
    assert downgraded.decision == "new"
    assert downgraded.rejected == {"v1": "downgrade:browserVersion"}


def test_blocking_needs_two_shared_keys() -> None:
    far = profile(
        ja4="other",
        webglRenderer=None,
        timeZone="Europe/Berlin",
        screenWidth=None,
        screenHeight=None,
    )
    decision = match(far, [known()])
    assert (decision.decision, decision.candidates) == ("new", 0)


def test_moderate_soft_differences_give_a_probable_link() -> None:
    decision = match(profile(timeZone="Asia/Tokyo", languages=("ja-JP",), math="m2"), [known()])
    assert decision.decision == "probable"
    assert MATCH_V0.tau_low <= decision.score < MATCH_V0.tau_high
    assert decision.visitor_id == "v1"


def test_large_soft_differences_mean_a_new_visitor() -> None:
    different = profile(
        timeZone="Asia/Tokyo",
        languages=("ja-JP",),
        acceptLanguage="ja-JP",
        math="m2",
        audio="a2",
        voices=frozenset({"x"}),
        webglExtensions=frozenset({"y"}),
        webglParameters="p2",
    )
    decision = match(different, [known()])
    assert decision.decision == "new" and decision.visitor_id is None
    assert decision.score is not None and decision.score < MATCH_V0.tau_low


def test_flags_for_language_and_platform_contradictions() -> None:
    assert match(profile(acceptLanguage="en-US,en;q=0.9"), [known()]).flags == ("bot",)
    assert match(profile(platform="MacIntel"), [known()]).flags == ("spoof",)
    ipad = profile(os="ipados", platform="iPad")
    assert match(ipad, [known(os="ipados", platform="iPad")]).flags == ()
    assert match(profile(os="ios", platform="iPad"), [known()]).flags == ("spoof",)


def test_candidates_outside_the_window_are_ignored() -> None:
    assert match(profile(), [known(days_ago=31)]).decision == "new"
    assert match(profile(), [known(days_ago=29)]).decision == "link"


def test_ties_go_to_the_most_recent_visitor() -> None:
    decision = match(profile(), [known("v-old", days_ago=5), known("v-new", days_ago=1)])
    assert decision.visitor_id == "v-new"
    twins = match(profile(), [known("b", days_ago=2), known("a", days_ago=2)])
    assert twins.visitor_id == "a"


def test_decisions_are_deterministic() -> None:
    candidates = [known("v1"), known("v2", hardwareConcurrency=4), known("v3", canvas="z")]
    first = match(profile(canvas="q"), candidates).as_dict()
    assert match(profile(canvas="q"), list(reversed(candidates))).as_dict() == first
    assert first["rejected"] == {"v2": "hard:hardwareConcurrency"}


def test_distinct_devices_do_not_merge() -> None:
    cohort = [
        known(f"v{i}", stored=f"c{i}", hardwareConcurrency=2 + i % 7, screenWidth=1280 + i)
        for i in range(60)
    ]
    for candidate in cohort:
        own = MatchProfile(attributes=candidate.profile.attributes, observed_at=T0)
        decision = match(own, cohort)
        assert decision.visitor_id == candidate.visitor_id


def test_profiles_are_extracted_from_raw_evidence() -> None:
    fonts = signal(
        "render.fonts",
        fonts_raw(installed=["Arial", "Segoe UI"], probed=["Arial", "Segoe UI", "Menlo"]),
    )
    ev = evidence([*chrome_windows_session(), fonts, *server_records()], network=NETWORK_VALUES)
    extracted = profile_from_evidence(ev, stored_id="c1", observed_at=T0)
    assert extracted.get("os") == "windows" and extracted.get("browser") == "chrome"
    assert extracted.get("ipPrefix") == "203.0.113.0/24"
    assert extracted.get("ja4") == NETWORK_VALUES["ja4"]
    assert extracted.get("cpuArch") == "x86"
    assert extracted.get("webglRenderer") == NVIDIA_ANGLE
    assert "WEBGL_debug_renderer_info" in extracted.get("webglExtensions")
    assert extracted.get("plugins") == frozenset(
        {
            "PDF Viewer",
            "Chrome PDF Viewer",
            "Chromium PDF Viewer",
            "Microsoft Edge PDF Viewer",
            "WebKit built-in PDF",
        }
    )
    assert len(extracted.get("shaderPrecision")) == 32
    assert len(extracted.get("webglParameters")) == 32
    assert extracted.get("fonts") == frozenset({"Arial", "Segoe UI"})
    assert extracted.get("acceptLanguage").startswith("ko-KR")
    assert len(extracted.get("canvas")) == 32
    assert extracted.stored_id == "c1" and extracted.private_mode is False
    decision = match(extracted, [Candidate("v1", extracted, T0, frozenset({"c1"}))])
    assert decision.method == "stored-id"


def test_profiles_read_the_gecko_renderer_and_header_objects() -> None:
    headers = {
        "headers": [
            {"name": "Host", "value": "lab.example"},
            {"name": "Accept-Language", "value": "en-US,en;q=0.5"},
        ]
    }
    client = chrome_windows_session(drop=["render.webgl-params"])
    gecko = signal("render.webgl-params", firefox_webgl_raw("NVIDIA GeForce GTX 980, or similar"))
    extracted = profile_from_evidence(
        evidence([*client, gecko, *server_records(net_http_headers=headers)])
    )
    assert extracted.get("webglRenderer") == "NVIDIA GeForce GTX 980, or similar"
    assert extracted.get("acceptLanguage") == "en-US,en;q=0.5"
    assert extracted.get("fonts") is None  # render.fonts was not collected


def test_ip_prefixes() -> None:
    assert ip_prefix("203.0.113.77") == "203.0.113.0/24"
    assert ip_prefix("2001:db8:abcd:12::1") == "2001:db8:abcd::/48"
    assert ip_prefix("not-an-ip") is None and ip_prefix(None) is None


def test_naive_datetimes_are_rejected() -> None:
    with pytest.raises(ValueError):
        MatchProfile(attributes={}, observed_at=datetime(2026, 12, 1))
    with pytest.raises(ValueError):
        Candidate("v1", MatchProfile(), last_seen=datetime(2026, 12, 1))
