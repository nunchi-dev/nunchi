"""Visitor matching v0 on synthetic profiles (plan §5.5; WWW '26 table 3 as a scenario list)."""

from __future__ import annotations

import dataclasses
import random
import tracemalloc
from collections.abc import Iterator, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from synthetic import (
    CHROME_WIN_UA,
    NETWORK_VALUES,
    NVIDIA_ANGLE,
    canvas_raw,
    chrome_windows_session,
    consistent_session,
    evidence,
    firefox_webgl_raw,
    fonts_raw,
    server_records,
    signal,
    webgl_raw,
)

from nunchi_analysis.matching import (
    MATCH_V0,
    Candidate,
    MatchProfile,
    ip_prefix,
    match,
    profile_from_evidence,
)
from nunchi_analysis.normalize import _registry, get_normalizer, normalize_result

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
    "canvasNoise": "none",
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
    assert decision.score == 1.0 and decision.held == ()
    assert decision.top_features()[0].attribute == "canvas"  # weight 2, then by name


def test_stored_identifier_wins_and_flags_os_changes() -> None:
    changed = profile(stored_id="c1", os="macos", browser="safari", colorDepth=30, ipPrefix=None)
    decision = match(changed, [known()])
    assert (decision.decision, decision.method, decision.visitor_id) == ("link", "stored-id", "v1")
    assert decision.flags == ("spoof",)
    unknown = match(profile(stored_id="c9"), [known()])
    assert unknown.method == "fuzzy"


def test_inside_the_same_slash_24_canvas_fonts_and_shaders_lower_the_score() -> None:
    """Plan §5.5 step 5 tolerates these changes inside the /24. Since review round 4 they enter the
    score; a canvas change is hardware evidence that differs, so the visitor is held as a candidate
    instead of linked."""
    canvas = match(profile(canvas="canvas-2"), [known()])
    assert (canvas.decision, canvas.visitor_id) == ("probable", "v1")
    assert canvas.held == ("hardware-differs:canvas",)
    assert canvas.score == pytest.approx(26.5 / 28.5)
    for name, value in (("fonts", frozenset({"Arial"})), ("shaderPrecision", "p2")):
        decision = match(profile(**{name: value}), [known()])
        assert (decision.decision, decision.held) == ("link", ()), name
        assert decision.score is not None and decision.score < 1.0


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
    assert "private-mode" in lenient.held
    assert match(profile(private=True), [known()]).held == ("private-mode",)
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
    # A language tag is ASCII; other text compares as written, which no Unicode version changes.
    accent = profile(acceptLanguage=chr(0xC9), languages=(chr(0xE9),))
    assert match(accent, [known()]).flags == ("bot",)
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


EXTRA_FONT = frozenset({*BASE["fonts"], "Meiryo"})
EXTRA_VOICE = frozenset({*BASE["voices"], "Microsoft Haruka - Japanese (Japan)"})


@pytest.mark.parametrize(
    ("observed", "true_visitor", "look_alike", "reason"),
    [
        # a browser update changed X's canvas; Y, the same laptop model, is updated already
        (
            {"canvas": "canvas-2"},
            {},
            {"canvas": "canvas-2", "timeZone": "Asia/Tokyo", "fonts": EXTRA_FONT},
            "hardware-differs:canvas",
        ),
        # one WebGL step failed on X's stored visit
        (
            {},
            {"webglParameters": None},
            {"fonts": EXTRA_FONT, "voices": EXTRA_VOICE},
            "hardware-one-sided:webglParameters",
        ),
    ],
)
def test_a_held_best_candidate_is_not_passed_over_for_a_look_alike(
    observed: dict[str, Any], true_visitor: dict[str, Any], look_alike: dict[str, Any], reason: str
) -> None:
    """Review round 5, analysis-metrics-matching-r5-1: two laptops of one model and image on an
    office /24. The true visitor X is held for an ordinary reason and still scores best; the
    colleague Y could be linked alone. X is held as probable and Y is never linked."""
    observation = profile(**observed)
    x, y = known("x-true", **true_visitor), known("y-colleague", **look_alike)
    alone_x, alone_y = match(observation, [x]), match(observation, [y])
    assert alone_x.decision == "probable" and alone_x.held == (reason,)
    assert alone_y.decision == "link" and alone_x.score > alone_y.score
    for candidates in ([x, y], [y, x]):
        decision = match(observation, candidates)
        assert (decision.decision, decision.visitor_id) == ("probable", "x-true")
        assert decision.held == (reason,) and decision.score == alone_x.score


def test_scores_do_not_depend_on_the_python_version() -> None:
    """Review analysis-metrics-matching-r10-1: ``sum()`` of floats gives another last digit on
    Python 3.11 than later. There the first candidate scored one digit more and was linked, and
    the second case was held at 0.8499999999999999."""
    names = [f"n{i}" for i in range(40)]
    full, most, fewer = frozenset(names), frozenset(names[:38]), frozenset(names[:36])
    visit = profile(browserVersion="144.0.0.0", fonts=full, webglExtensions=full)
    fonts = known("a-fonts", days_ago=9, stored="c1", fonts=most, webglExtensions=full)
    extensions = known("b-ext", days_ago=1, stored="c2", fonts=full, webglExtensions=fewer)
    scores = [match(visit, [candidate]).score for candidate in (fonts, extensions)]
    assert scores == [0.9947368421052633, 0.9947368421052633]
    assert match(visit, [fonts, extensions]).visitor_id == "b-ext"  # a tie: the latest seen

    changed = {"timeZone": "Europe/Berlin", "languages": ("de",), "fonts": frozenset(names[:37])}
    visit = profile(browserVersion="144.0.0.0", plugins=None, **changed)
    decision = match(visit, [known(plugins=None, fonts=full)])
    assert (decision.score, decision.decision, decision.held) == (0.85, "link", ())


def test_a_large_set_costs_a_candidate_next_to_nothing() -> None:
    """Review analysis-metrics-matching-r10-2: the client's set is not copied for each visitor."""
    large = frozenset(f"e{i}" for i in range(200_000)) | BASE["webglExtensions"]
    visit, visitor = profile(webglExtensions=large), known()
    tracemalloc.start()
    decision = match(visit, [visitor])
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert peak < 2**20
    similarity = {c.attribute: c.similarity for c in decision.contributions}["webglExtensions"]
    assert similarity == len(BASE["webglExtensions"]) / len(large)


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
    alone = match(profile(), [sparse])
    assert (alone.decision, alone.visitor_id) == ("new", None)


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
    assert (decision.decision, decision.visitor_id) == ("new", None)
    sparse = Candidate(
        "v-sparse",
        MatchProfile(attributes={name: BASE[name] for name in T0_FIELDS}),
        T0 - timedelta(minutes=5),
        frozenset({"x"}),
    )
    other = match(profile(**OTHER_DEVICE), [sparse])
    assert (other.decision, other.visitor_id) == ("new", None)


def test_profiles_without_render_and_audio_evidence_do_not_link() -> None:
    blocked = ["render.canvas2d", "render.webgl-params", "engine.math", "audio.offline.compressor"]
    ev = evidence(
        [*chrome_windows_session(drop=blocked), *server_records()], network=NETWORK_VALUES
    )
    observation = profile_from_evidence(ev, observed_at=T0)
    decision = match(observation, [known("v-colleague", days_ago=1 / 24, **OTHER_DEVICE)])
    assert (decision.decision, decision.visitor_id) == ("new", None)


SOFTWARE_ONLY = {
    "fonts": {"fonts": BASE["fonts"]},
    "audio-voices": {"audio": BASE["audio"], "voices": BASE["voices"]},
    "audio": {"audio": BASE["audio"]},
}


@pytest.mark.parametrize("extra", list(SOFTWARE_ONLY.values()), ids=list(SOFTWARE_ONLY))
def test_software_evidence_on_top_of_the_early_fields_never_links(extra: dict[str, Any]) -> None:
    """Review round 4, analysis-metrics-matching-3: fonts, or audio and voices, follow the OS image
    and browser build. Agreeing on them on top of the early fields, with every hardware attribute
    missing, linked at 1.0 to a colleague on other hardware (variants 1, 2, 5, 6 and 7)."""
    t0 = {name: BASE[name] for name in T0_FIELDS}
    other = {name: value for name, value in OTHER_DEVICE.items() if name not in extra}
    observation = MatchProfile(attributes={**t0, **extra}, observed_at=T0)
    colleague = known("v-colleague", days_ago=1 / 24, **other)
    decision = match(observation, [colleague])
    assert (decision.decision, decision.visitor_id) == ("new", None)
    assert decision.held[:3] == (
        "hardware-one-sided:canvas",
        "hardware-one-sided:webglRenderer",
        "hardware-one-sided:webglParameters",
    )
    assert decision.score is not None and decision.score < MATCH_V0.tau_low
    # the visitor's own full profile does not make it a link either: the evidence is missing
    own = match(observation, [known()])
    assert own.decision == "new" and "hardware-one-sided:canvas" in own.held
    # 5: a sparse stored candidate of this shape does not absorb a full visitor on other hardware
    sparse = Candidate(
        "v-sparse", MatchProfile(attributes={**t0, **extra}), T0 - timedelta(hours=1), frozenset()
    )
    assert match(profile(**other), [sparse]).decision == "new"
    # 6: no shared network or JA4; blocking by time zone and screen size only
    far = MatchProfile(
        attributes={**t0, **extra, "ipPrefix": "198.51.100.0/24", "ja4": "other"}, observed_at=T0
    )
    assert match(far, [colleague]).decision == "new"
    # 7: fifty devices of one model, each with its own GPU, canvas and audio
    cohort = [
        known(
            f"v{i}",
            days_ago=i,
            stored=f"c{i}",
            **{**other, "webglRenderer": f"gpu-{i}", "canvas": f"canvas-{i}", "audio": f"a-{i}"},
        )
        for i in range(50)
    ]
    crowd = match(observation, cohort)
    assert (crowd.decision, crowd.visitor_id, crowd.candidates) == ("new", None, 31)  # 0 to 30 days


VOICES_RAW = {
    "voices": [
        {
            "name": "Microsoft Heami - Korean (Korean)",
            "lang": "ko-KR",
            "voiceURI": "Microsoft Heami - Korean (Korean)",
            "localService": True,
            "default": True,
        }
    ]
}


def _session_profile(client: list[dict[str, Any]]) -> MatchProfile:
    ev = evidence([*client, *server_records()], network=NETWORK_VALUES)
    return profile_from_evidence(ev, observed_at=T0)


def test_sessions_without_hardware_evidence_do_not_link_through_raw_evidence() -> None:
    """Review round 4, analysis-metrics-matching-3 variants 3 and 4: a session whose canvas, WebGL
    and Math collectors did not run, with audio and voices or with fonts, linked at 1.0 to the
    full session of a colleague on another GPU; with its WebGL evidence present it is rejected."""
    voices = signal("audio.speech-voices", VOICES_RAW)
    fonts = signal(
        "render.fonts",
        fonts_raw(installed=["Arial", "Segoe UI"], probed=["Arial", "Segoe UI", "Menlo"]),
    )
    intel = {"unmaskedRenderer": OTHER_DEVICE["webglRenderer"], "parameters": {"3379": 8192}}
    colleague = _session_profile(
        [*chrome_windows_session({"render.webgl-params": intel}), voices, fonts]
    )
    stored = Candidate("v-colleague", colleague, T0 - timedelta(hours=1), frozenset({"c-col"}))
    no_hardware = ["render.canvas2d", "render.webgl-params", "engine.math"]
    sparse_sessions = {
        "env-audio-voices": [*chrome_windows_session(drop=no_hardware), voices],
        "env-fonts": [
            *chrome_windows_session(drop=[*no_hardware, "audio.offline.compressor"]),
            fonts,
        ],
    }
    for name, client in sparse_sessions.items():
        observation = _session_profile(client)
        assert observation.get("canvas") is None and observation.get("webglRenderer") is None
        decision = match(observation, [stored])
        assert (decision.decision, decision.visitor_id) == ("new", None), name
        assert "hardware-one-sided:canvas" in decision.held, name
        sparse = Candidate("v-sparse", observation, T0 - timedelta(hours=1), frozenset({"x"}))
        assert match(colleague, [sparse]).decision == "new", name
    control = match(_session_profile([*chrome_windows_session(), voices, fonts]), [stored])
    assert control.rejected == {"v-colleague": "hard:webglRenderer"}


def test_profiles_that_agree_without_canvas_or_webgl_are_only_candidates() -> None:
    """Hardware evidence must be held by both profiles: canvas, or the WebGL renderer together
    with the WebGL parameters."""
    gone = {name: None for name in ("canvas", "webglRenderer", "webglParameters")}
    held = match(profile(**gone), [known(**gone)])
    assert (held.decision, held.visitor_id, held.held) == ("probable", "v1", ("hardware-absent",))
    assert held.score == 1.0
    renderer_only = {"canvas": None, "webglParameters": None}
    partial = match(profile(**renderer_only), [known(**renderer_only)])
    assert (partial.decision, partial.held) == ("probable", ("hardware-absent",))
    for kept in ({"canvas": None}, {"webglRenderer": None, "webglParameters": None}):
        assert match(profile(**kept), [known(**kept)]).decision == "link", kept


def test_canvas_noise_on_every_visit_never_links_by_fingerprint() -> None:
    """Firefox resistFingerprinting, Brave farbling across sessions and Safari's advanced
    fingerprinting protection change the canvas on every visit. Not linking such a visitor by
    fingerprint is the right result (docs/matching.md); a stored identifier still links."""
    first = known(canvas="noise-0", canvasNoise="per-call")
    for visit in range(1, 5):
        noisy = profile(canvas=f"noise-{visit}", canvasNoise="per-call")
        decision = match(noisy, [first])
        assert (decision.decision, decision.visitor_id) == ("probable", "v1")
        assert decision.held == ("hardware-differs:canvas", "hardware-noise:canvas")
        elsewhere = MatchProfile(
            {**noisy.attributes, "ipPrefix": "198.51.100.0/24"}, observed_at=T0
        )
        assert match(elsewhere, [first]).rejected == {"v1": "ip-context:canvas"}
    cookie = match(profile(canvas="noise-9", canvasNoise="per-call", stored_id="c1"), [first])
    assert (cookie.decision, cookie.method) == ("link", "stored-id")


@pytest.mark.parametrize("side", ["observation", "candidate", "both"])
def test_a_canvas_that_a_defense_altered_is_no_hardware_evidence(side: str) -> None:
    """A readout with a per-site verdict (Brave's or Firefox's keyed noise, or a blank image from a
    blocker) can agree between two different browsers, so it never links, even with the WebGL
    pair agreeing."""
    observation = profile(canvasNoise="per-site" if side != "candidate" else "none")
    candidate = known(canvasNoise="per-site" if side != "observation" else "none")
    decision = match(observation, [candidate])
    assert (decision.decision, decision.visitor_id) == ("probable", "v1")
    assert (decision.score, decision.held) == (1.0, ("hardware-noise:canvas",))


def test_a_canvas_without_a_noise_verdict_needs_the_webgl_pair() -> None:
    unknown = {"canvasNoise": None}
    assert match(profile(**unknown), [known(**unknown)]).decision == "link"  # WebGL pair
    no_webgl = {"canvasNoise": None, "webglRenderer": None, "webglParameters": None}
    held = match(profile(**no_webgl), [known(**no_webgl)])
    assert (held.decision, held.held) == ("probable", ("hardware-unverified:canvas",))
    one_sided = match(profile(canvasNoise="unknown", webglRenderer=None), [known()])
    assert (one_sided.decision, one_sided.held) == (
        "probable",
        ("hardware-one-sided:webglRenderer",),
    )


def test_profiles_carry_the_canvas_noise_verdict() -> None:
    def verdict(*canvas: dict[str, Any]) -> Any:
        client = [*chrome_windows_session(drop=["render.canvas2d"]), *canvas]
        return _session_profile(client).get("canvasNoise")

    assert _session_profile(chrome_windows_session()).get("canvasNoise") == "none"
    deviating = canvas_raw(knownAnswerDeviation=7)
    assert verdict(signal("render.canvas2d", deviating, v=2, runs=2, stable=True)) == "per-site"
    assert verdict(signal("render.canvas2d", canvas_raw(), v=2, runs=2, stable=False)) == "per-call"
    assert verdict(signal("render.canvas2d", canvas_raw(variants=[]), v=2)) == "unknown"
    assert verdict() is None


def test_the_audit_record_says_why_a_candidate_was_not_linked() -> None:
    record = match(profile(canvas="canvas-2", math="m2"), [known()]).as_dict()
    assert (record["decision"], record["visitorId"]) == ("probable", "v1")
    assert record["held"] == ["hardware-differs:canvas"]  # the score alone would link
    low = match(profile(canvas=None, fonts=None, audio=None, voices=None), [known()]).as_dict()
    assert low["held"] == ["hardware-one-sided:canvas", "score"]
    assert match(profile(), [known()]).as_dict()["held"] == []


def test_policies_name_scored_hardware_attributes() -> None:
    for hardware in ((), (("canvas",), ()), (("userAgent",),), (("nope",),)):
        with pytest.raises(ValueError):
            dataclasses.replace(MATCH_V0, hardware=hardware)


HARDWARE = ("canvas", "webglRenderer", "webglParameters")
ALTERNATIVES: dict[str, Any] = {
    "canvas": "canvas-2",
    "canvasNoise": "per-site",
    "webglRenderer": OTHER_DEVICE["webglRenderer"],
    "webglParameters": "parameters-2",
    "fonts": frozenset({"Arial"}),
    "shaderPrecision": "precision-2",
    "timeZone": "Asia/Tokyo",
    "languages": ("ja-JP",),
    "acceptLanguage": "ja-JP",
    "webglExtensions": frozenset({"EXT_blend_minmax"}),
    "math": "math-2",
    "audio": "audio-2",
    "voices": frozenset({"Microsoft Heami"}),
    "plugins": frozenset(),
    "availWidth": 1880,
    "browserVersion": "144.0.0.0",
    "hardwareConcurrency": 4,
    "ipPrefix": "198.51.100.0/24",
    "ja4": "other-ja4",
}


def _random_side(rng: random.Random, change: float, drop: float, names: tuple[str, ...]) -> dict:
    attributes = dict(BASE)
    for name in names:
        if name in ALTERNATIVES and rng.random() < change:
            attributes[name] = ALTERNATIVES[name]
        if rng.random() < drop:
            attributes.pop(name, None)
    return attributes


def _random_profiles(rng: random.Random) -> tuple[dict[str, Any], dict[str, Any]]:
    """Two attribute sets: either everything may change or go missing, or only the hardware-bound
    attributes do, so that the rest of the score is as high as it gets."""
    names = tuple(BASE) if rng.random() < 0.5 else (*HARDWARE, "canvasNoise")
    change, drop = rng.choice(((0.15, 0.1), (0.3, 0.3), (0.05, 0.05)))
    return _random_side(rng, change, drop, names), _random_side(rng, change, drop, names)


def _hardware_bad(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    """Canvas or the GPU differs where both profiles hold it, or one profile only holds it."""
    return any(
        (name in left) != (name in right) or left.get(name) != right.get(name) for name in HARDWARE
    )


def _linkable(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    """The whole hardware rule, written independently of the engine."""
    verdicts = {left.get("canvasNoise"), right.get("canvasNoise")}
    if _hardware_bad(left, right) or verdicts & {"per-call", "per-site"}:
        return False
    canvas = "canvas" in left and verdicts == {"none"}
    return canvas or {"webglRenderer", "webglParameters"} <= left.keys()


def test_random_pairs_with_differing_or_one_sided_hardware_never_link() -> None:
    """Review round 4, analysis-metrics-matching-3 (property): for random profile pairs in which
    canvas or the GPU (WebGL renderer or parameters) differs where both hold it, or only one
    holds it, match() never links, in either direction and whatever else agrees."""
    rng = random.Random(20261203)
    outcomes: dict[tuple[bool, str], int] = {}
    for _ in range(6000):
        left, right = _random_profiles(rng)
        private = rng.random() < 0.1
        observation = MatchProfile(attributes=left, observed_at=T0, private_mode=private)
        candidate = Candidate("v1", MatchProfile(attributes=right), T0 - timedelta(hours=1))
        decision = match(observation, [candidate])
        bad = _hardware_bad(observation.attributes, candidate.profile.attributes)
        outcomes[bad, decision.decision] = outcomes.get((bad, decision.decision), 0) + 1
        if bad:
            assert decision.decision != "link", (left, right)
        if decision.decision == "link":
            assert not private and decision.held == ()
            assert _linkable(observation.attributes, candidate.profile.attributes), (left, right)
    # the generator reaches every outcome, so the property is not vacuous
    assert outcomes.get((True, "probable"), 0) > 500
    assert outcomes.get((False, "link"), 0) > 500


def test_a_link_among_many_candidates_always_agrees_on_hardware() -> None:
    rng = random.Random(42)
    for _ in range(1500):
        observation_attributes, _ = _random_profiles(rng)
        observation = MatchProfile(attributes=observation_attributes, observed_at=T0)
        candidates = [
            Candidate(f"v{i}", MatchProfile(attributes=_random_profiles(rng)[1]), T0)
            for i in range(4)
        ]
        decision = match(observation, candidates)
        if decision.decision == "link":
            chosen = next(c for c in candidates if c.visitor_id == decision.visitor_id)
            assert _linkable(observation.attributes, chosen.profile.attributes)


def test_only_the_best_scoring_candidate_is_ever_linked() -> None:
    """Review round 5, analysis-metrics-matching-r5-1 (property): among random candidates the
    decision follows the best score; a link goes to the best-scoring candidate, and when that one
    is held nobody is linked, even if a candidate that scores lower could be."""
    rng = random.Random(20261205)
    links = passed_over = 0
    for _ in range(1500):
        observation_attributes, _ = _random_profiles(rng)
        observation = MatchProfile(attributes=observation_attributes, observed_at=T0)
        candidates = [
            Candidate(f"v{i}", MatchProfile(attributes=_random_profiles(rng)[1]), T0)
            for i in range(4)
        ]
        alone = {c.visitor_id: match(observation, [c]) for c in candidates}
        scores = [d.score for d in alone.values() if d.score is not None]
        decision = match(observation, candidates)
        if not scores:
            assert decision.decision == "new" and decision.score is None
            continue
        assert decision.score == max(scores)
        if decision.decision == "link":
            links += 1
            assert alone[decision.visitor_id].decision == "link"
        elif any(d.decision == "link" for d in alone.values()):
            passed_over += 1
            assert decision.decision == "probable" and decision.held
    # the generator reaches both cases, so the property is not vacuous
    assert links > 100 and passed_over > 20, (links, passed_over)


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("fonts", 7),
        ("voices", 1.5),
        ("plugins", True),
        ("availWidth", "wide"),
        ("availWidth", 10**400),  # review round 4, analysis-metrics-matching-r4-1
        ("availWidth", float("nan")),
        ("canvas", ["x"]),
        ("webglParameters", {"x": 1}),
        ("canvasNoise", ["per-site"]),  # unknown: canvas is unverified, the WebGL pair links
    ],
)
def test_attributes_of_the_wrong_type_count_as_missing(name: str, value: Any) -> None:
    """A stored profile may hold anything; match() must not raise for every later visitor. A value
    of the wrong type counts as missing on that side: it lowers the score, and for hardware-bound
    evidence it holds the visitor as a candidate."""
    expected = ("probable", (f"hardware-one-sided:{name}",)) if name in HARDWARE else ("link", ())
    stored = Candidate("v1", MatchProfile(attributes={**BASE, name: value}), T0, frozenset())
    for decision in (match(profile(), [stored]), match(profile(**{name: value}), [known()])):
        assert (decision.decision, decision.held) == expected
        assert decision.visitor_id == "v1"


def test_missing_evidence_lowers_the_score_and_missing_canvas_holds_the_link() -> None:
    """Evidence one profile only holds is not neutral (review round 4): it stays in the score's
    denominator. Without canvas the visitor is at most a candidate; without audio and voices it
    still links on canvas and WebGL."""
    blocked = match(profile(canvas=None, fonts=None, audio=None, voices=None, math=None), [known()])
    assert (blocked.decision, blocked.visitor_id) == ("probable", "v1")
    assert blocked.held == ("hardware-one-sided:canvas", "score")
    assert blocked.score == pytest.approx(21 / 28.5)
    quiet = match(profile(audio=None, voices=None), [known()])
    assert (quiet.decision, quiet.held) == ("link", ())
    assert quiet.score == pytest.approx(26 / 28.5)


def test_empty_webgl_objects_are_no_evidence() -> None:
    """An ok WebGL record with empty ``parameters`` gave every browser one digest (review round 4,
    note under analysis-metrics-matching-3); WebGL parameters are now hardware evidence."""
    empty = {"parameters": {}, "shaderPrecisions": {}}
    extracted = _session_profile(chrome_windows_session({"render.webgl-params": empty}))
    assert extracted.get("webglParameters") is None and extracted.get("shaderPrecision") is None
    assert extracted.get("webglRenderer") == NVIDIA_ANGLE
    full = _session_profile(chrome_windows_session())
    assert full.get("webglParameters") is not None
    assert canvas_raw()["variants"] and webgl_raw()["parameters"]  # the defaults are not empty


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


def test_odd_raw_values_are_not_held() -> None:
    """A client may put any JSON value in a field; Python's own text of a list or an object
    depends on its Unicode version (review round 16 of #14)."""
    odd = [{"voiceURI": ["a"]}, {"voiceURI": {"a": 1}, "name": "b"}, {"lang": "en"}, 1]
    voices = {"voices": [*odd, {"voiceURI": "urn:c"}, {"name": "d"}]}
    raws = {"audio.speech-voices": voices, "env.hardware": {"deviceMemory": 10**400}}
    raws["env.screen"] = {"colorDepth": 10**400, "width": 1e400, "height": 1.5}
    held = _session_profile(chrome_windows_session(raws))
    assert held.get("voices") == {"urn:c", "d"}
    assert held.get("screenLong") is None
    assert match(held, [Candidate("v1", profile())]).decision == "new"


def _with_odd(node: Any, odd: Any) -> Iterator[Any]:
    """``odd``, and copies of ``node`` with ``odd`` in the place of one value, at any depth."""
    yield odd
    if isinstance(node, dict | list):
        for key, item in list(node.items() if isinstance(node, dict) else enumerate(node)):
            for changed in _with_odd(item, odd):
                copied = node.copy()
                copied[key] = changed
                yield copied


@pytest.mark.parametrize(
    "odd",
    [10**400, float("nan"), {"a": 10**400}, [10**400], "", None, [], {}],
    ids=["integer", "nan", "in-object", "in-list", "text", "null", "list", "object"],
)
def test_an_odd_value_costs_a_profile_its_own_record_at_most(odd: Any) -> None:
    """Review analysis-metrics-matching-r10-4: evidence in memory may hold a number that JSON
    cannot, and a value that cannot be normalized or hashed is not held."""
    client, server = consistent_session()
    records = client + server
    for index, record in enumerate(records):
        changed = list(records)
        rest = profile_from_evidence(evidence(records[:index] + records[index + 1 :])).attributes
        for raw in _with_odd(record["raw"], odd):
            changed[index] = {**record, "raw": raw}
            held = profile_from_evidence(evidence(changed)).attributes
            assert rest.items() <= held.items(), (record["id"], raw)


def test_the_user_agent_reads_alike_on_every_python_version() -> None:
    """Review analysis-metrics-matching-r10-3: U+11F50 is a digit from Unicode 15 on, which Python
    3.12 has and 3.11 has not. ua-parse-v2 ends the version before it on both."""
    old = CHROME_WIN_UA.replace("Chrome/143.0.0.0", f"Chrome/100{chr(0x11F50)}.0.0.0")
    assert old != CHROME_WIN_UA
    visitor = Candidate("v1", _session_profile(chrome_windows_session()))
    held = _session_profile(chrome_windows_session({"env.navigator": {"userAgent": old}}))
    assert held.get("browserVersion") == "100"
    assert match(held, [visitor]).rejected == {"v1": "downgrade:browserVersion"}


def test_the_profile_fixes_its_normalizers(monkeypatch: pytest.MonkeyPatch) -> None:
    """``match-profile-v1`` hashes the same when a signal gets a newer normalizer."""
    session = evidence(chrome_windows_session())
    before = profile_from_evidence(session)
    for signal_id in ("render.canvas2d", "audio.offline.compressor"):
        one = get_normalizer(f"norm-{signal_id}-v1")
        two = dataclasses.replace(one, version=2)
        monkeypatch.setitem(_registry._NORMALIZERS, two.algo, two)
        assert normalize_result(session.primary(signal_id)).algo == two.algo
    assert before.get("canvas") and before.get("audio")
    assert profile_from_evidence(session).attributes == before.attributes


def test_ip_prefixes() -> None:
    assert ip_prefix("203.0.113.77") == "203.0.113.0/24"
    assert ip_prefix("2001:db8:abcd:12::1") == "2001:db8:abcd::/48"
    assert ip_prefix("::ffff:203.0.113.77") == "203.0.113.0/24"
    assert ip_prefix("not-an-ip") is None and ip_prefix(None) is None


def test_naive_datetimes_are_rejected() -> None:
    with pytest.raises(ValueError):
        MatchProfile(attributes={}, observed_at=datetime(2026, 12, 1))
    with pytest.raises(ValueError):
        Candidate("v1", MatchProfile(), last_seen=datetime(2026, 12, 1))
