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
    "screenLong": 1920,
    "screenShort": 1080,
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
        ("screenLong", 2560),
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
    assert (lenient.decision, lenient.visitor_id) == ("probable", "v1")  # never more in private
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
        screenLong=None,
        screenShort=None,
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
        known(f"v{i}", stored=f"c{i}", hardwareConcurrency=2 + i % 7, screenLong=1280 + i)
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


def test_long_browser_versions_do_not_break_matching() -> None:
    """Review analysis-metrics-matching-1: int() refuses digit runs beyond 4300 characters."""
    poisoned = known("v-poisoned", browserVersion="9" * 4301 + ".0")
    decision = match(profile(), [poisoned, known()])
    assert decision.decision == "link"
    assert match(profile(browserVersion="9" * 4301), [known()]).decision == "link"


HEARTBEAT = {
    "acceptLanguage": BASE["acceptLanguage"],
    "ipPrefix": BASE["ipPrefix"],
    "ja4": BASE["ja4"],
}
LOCALE_ONLY = {
    name: BASE[name]
    for name in (
        "os", "browser", "browserVersion", "cpuArch", "hardwareConcurrency", "deviceMemory",
        "maxTouchPoints", "timeZone", "languages", "acceptLanguage", "ipPrefix", "ja4",
    )
}  # fmt: skip


@pytest.mark.parametrize("attributes", [HEARTBEAT, LOCALE_ONLY], ids=["heartbeat", "locale-only"])
def test_near_empty_observations_do_not_link(attributes: dict[str, Any]) -> None:
    """Review analysis-metrics-matching-3: missing evidence must not count as agreement."""
    sparse = MatchProfile(attributes=attributes, observed_at=T0)
    colleague = known("v-colleague", days_ago=1 / 24, webglRenderer="other", screenLong=2560)
    decision = match(sparse, [colleague])
    assert (decision.decision, decision.visitor_id) == ("new", None)
    assert decision.rejected == {"v-colleague": "coverage"}


def test_near_empty_candidates_do_not_absorb_visitors() -> None:
    sparse = Candidate(
        "v-sparse", MatchProfile(attributes=HEARTBEAT), T0 - timedelta(hours=1), frozenset({"x"})
    )
    decision = match(profile(), [sparse, known("v-real", days_ago=2)])
    assert (decision.decision, decision.visitor_id) == ("link", "v-real")
    assert decision.rejected == {"v-sparse": "coverage"}


NINE_HARD = (
    "os", "browser", "browserVersion", "cpuArch", "colorDepth", "pixelDepth",
    "hardwareConcurrency", "deviceMemory", "maxTouchPoints",
)  # fmt: skip
OFFICE = {name: BASE[name] for name in (*NINE_HARD, "acceptLanguage", "ipPrefix", "ja4")}
COLLEAGUE = {"webglRenderer": "other GPU", "screenLong": 2560}


@pytest.mark.parametrize(
    "attributes",
    [
        # A: disagreeing canvas, fonts and shader inside the same /24 filled the gate
        {**OFFICE, "canvas": "canvas-mine", "fonts": frozenset({"Arial"}), "shaderPrecision": "p"},
        # B: WebGL blocked, so 11 hard attributes plus Accept-Language and a different canvas
        {
            **OFFICE,
            "screenLong": 2560,
            "screenShort": 1080,
            "canvas": "canvas-mine",
            "fonts": frozenset({"Arial"}),
        },
        # C: empty sets on both sides counted as agreement
        {
            **OFFICE,
            "canvas": "x",
            "fonts": frozenset(),
            "voices": frozenset(),
            "plugins": frozenset(),
            "webglExtensions": frozenset(),
        },
    ],
    ids=["ip-attributes", "webgl-blocked", "empty-sets"],
)
def test_coverage_counts_only_what_enters_the_score(attributes: dict[str, Any]) -> None:
    """Review round 2, analysis-metrics-matching-3: an office colleague is not the visitor."""
    empties = {
        "fonts": frozenset(),
        "voices": frozenset(),
        "plugins": frozenset(),
        "webglExtensions": frozenset(),
    }
    colleague = known("v-colleague", days_ago=1 / 24, **COLLEAGUE, **empties)
    decision = match(MatchProfile(attributes=attributes, observed_at=T0), [colleague])
    assert (decision.decision, decision.rejected) == ("new", {"v-colleague": "coverage"})


def test_sparse_stored_candidates_with_ip_attributes_do_not_absorb_visitors() -> None:
    sparse = Candidate(
        "v-sparse",
        MatchProfile(
            attributes={
                **OFFICE,
                "canvas": "c",
                "fonts": frozenset({"Arial"}),
                "shaderPrecision": "p",
            }
        ),
        T0 - timedelta(hours=1),
        frozenset({"x"}),
    )
    decision = match(profile(), [sparse, known("v-real", days_ago=2)])
    assert (decision.decision, decision.visitor_id) == ("link", "v-real")
    assert decision.rejected == {"v-sparse": "coverage"}


T0_FIELDS = (
    "os", "browser", "browserVersion", "colorDepth", "pixelDepth", "hardwareConcurrency",
    "deviceMemory", "maxTouchPoints", "screenLong", "screenShort", "timeZone", "languages",
    "acceptLanguage", "ipPrefix", "ja4",
)  # fmt: skip
OTHER_DEVICE = {
    "webglRenderer": "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    "canvas": "canvas-other",
    "fonts": frozenset({"Arial", "Calibri"}),
    "shaderPrecision": "precision-other",
    "webglExtensions": frozenset({"EXT_color_buffer_half_float"}),
    "webglParameters": "parameters-other",
    "math": "math-other",
    "audio": "audio-other",
    "voices": frozenset({"Microsoft Heami"}),
    "plugins": frozenset({"Other PDF"}),
}


def test_cheap_early_fields_alone_never_link() -> None:
    """Review round 3, analysis-metrics-matching-3: user agent, screen, hardware and locale
    passed the weight gate (hard 10, total 15) and linked a colleague with the same laptop model
    but another GPU, canvas, fonts and audio."""
    t0 = MatchProfile(attributes={name: BASE[name] for name in T0_FIELDS}, observed_at=T0)
    colleague = known("v-colleague", days_ago=1 / 24, **OTHER_DEVICE)
    decision = match(t0, [colleague])
    assert (decision.decision, decision.rejected) == ("new", {"v-colleague": "coverage"})
    sparse = Candidate(
        "v-sparse",
        MatchProfile(attributes={name: BASE[name] for name in T0_FIELDS}),
        T0 - timedelta(minutes=5),
        frozenset({"x"}),
    )
    other = match(profile(**OTHER_DEVICE), [sparse])
    assert (other.decision, other.rejected) == ("new", {"v-sparse": "coverage"})


def test_profiles_without_render_and_audio_evidence_do_not_link() -> None:
    blocked = ["render.canvas2d", "render.webgl-params", "engine.math", "audio.offline.compressor"]
    ev = evidence(
        [*chrome_windows_session(drop=blocked), *server_records()], network=NETWORK_VALUES
    )
    observation = profile_from_evidence(ev, observed_at=T0)
    decision = match(observation, [known("v-colleague", days_ago=1 / 24, **OTHER_DEVICE)])
    assert (decision.decision, decision.rejected) == ("new", {"v-colleague": "coverage"})


def test_one_distinctive_match_besides_the_cheap_fields_is_not_enough() -> None:
    t0 = {name: BASE[name] for name in T0_FIELDS}
    audio_only = MatchProfile(attributes={**t0, "audio": BASE["audio"]}, observed_at=T0)
    assert match(audio_only, [known()]).rejected == {"v1": "coverage"}
    with_fonts = MatchProfile(attributes={**t0, "fonts": BASE["fonts"]}, observed_at=T0)
    assert match(with_fonts, [known()]).decision == "link"


@pytest.mark.parametrize(
    ("name", "value"),
    [("fonts", 7), ("voices", 1.5), ("plugins", True), ("availWidth", "wide"), ("canvas", ["x"])],
)
def test_attributes_of_the_wrong_type_count_as_missing(name: str, value: Any) -> None:
    """A stored profile may hold anything; match() must not raise for every later visitor."""
    stored = Candidate("v1", MatchProfile(attributes={**BASE, name: value}), T0, frozenset())
    assert match(profile(), [stored]).decision == "link"
    assert match(profile(**{name: value}), [known()]).decision == "link"


def test_missing_collectors_still_link_with_enough_evidence() -> None:
    blocked = profile(canvas=None, fonts=None, audio=None, voices=None, math=None)
    assert match(blocked, [known()]).decision == "link"


def test_private_mode_needs_the_same_network_or_time_zone() -> None:
    """Review analysis-metrics-matching-4: a same-model device elsewhere is not the visitor."""
    paris = profile(
        private=True,
        ipPrefix="198.51.100.0/24",
        timeZone="Europe/Paris",
        languages=("fr-FR", "fr"),
        acceptLanguage="fr-FR,fr;q=0.9",
        canvas="c-paris",
        fonts=frozenset({"Arial"}),
        math="m-paris",
        audio="a-paris",
        voices=frozenset({"Thomas"}),
    )
    decision = match(paris, [known("v-seoul")])
    assert (decision.decision, decision.rejected) == ("new", {"v-seoul": "private-context"})
    travelling = profile(private=True, ipPrefix="198.51.100.0/24")  # same time zone, new network
    assert match(travelling, [known()]).decision == "probable"
    other_locale = profile(private=True, languages=("fr-FR",), acceptLanguage="fr-FR")
    assert match(other_locale, [known()]).score < 1.0  # the locale is scored in private mode


def test_rotated_screens_compare_alike() -> None:
    """Review analysis-metrics-matching-5: Android reports the current orientation."""
    phone = {"screenLong": 915, "screenShort": 412, "os": "android", "maxTouchPoints": 5}
    portrait = known(**phone)
    assert match(profile(**phone), [portrait]).decision == "link"
    android = signal("env.screen", {"width": 915, "height": 412, "colorDepth": 24})
    extracted = profile_from_evidence(evidence([android]))
    assert (extracted.get("screenLong"), extracted.get("screenShort")) == (915, 412)
    rotated = signal("env.screen", {"width": 412, "height": 915, "colorDepth": 24})
    assert profile_from_evidence(evidence([rotated])).attributes == extracted.attributes


def test_ip_prefixes() -> None:
    assert ip_prefix("203.0.113.77") == "203.0.113.0/24"
    assert ip_prefix("2001:db8:abcd:12::1") == "2001:db8:abcd::/48"
    assert ip_prefix("not-an-ip") is None and ip_prefix(None) is None


def test_naive_datetimes_are_rejected() -> None:
    with pytest.raises(ValueError):
        MatchProfile(attributes={}, observed_at=datetime(2026, 12, 1))
    with pytest.raises(ValueError):
        Candidate("v1", MatchProfile(), last_seen=datetime(2026, 12, 1))
