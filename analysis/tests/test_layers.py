import pytest
from synthetic import (
    FIREFOX_WIN_UA,
    NETWORK_VALUES,
    canvas_raw,
    chrome_windows_session,
    evidence,
    firefox_webgl_raw,
    navigator_raw,
    screen_raw,
    signal,
)

from nunchi_analysis.contract import SignalResult
from nunchi_analysis.derive import compute_derivation
from nunchi_analysis.layers import (
    BROWSER_FP_COMPONENTS,
    cpu_architecture,
    p0f_stack_signature,
)
from nunchi_analysis.recompute import recompute
from nunchi_analysis.versioning import UnknownAlgorithmError


def layers(records: list[dict], **kwargs: object) -> dict:
    return recompute(evidence(records, **kwargs)).fingerprints["layers"]


def test_browser_fp_survives_volatile_changes_and_follows_stable_ones() -> None:
    base = layers(chrome_windows_session())["browserFP"]
    volatile = chrome_windows_session(
        {
            "env.screen": screen_raw(innerWidth=900, outerHeight=700, screenY=12),
            "env.navigator": navigator_raw(onLine=False),
        }
    )
    assert layers(volatile)["browserFP"]["value"] == base["value"]
    noisy = chrome_windows_session({"render.canvas2d": canvas_raw(knownAnswerDeviation=12)})
    assert layers(noisy)["browserFP"]["value"] == base["value"]
    other_canvas = canvas_raw()
    other_canvas["variants"][0]["pngSha256"] = "f" * 64
    changed = chrome_windows_session({"render.canvas2d": other_canvas})
    assert layers(changed)["browserFP"]["value"] != base["value"]


def test_browser_fp_reports_missing_and_failed_components() -> None:
    complete = layers(chrome_windows_session())["browserFP"]
    assert complete["complete"] is True and complete["missing"] == []
    assert sorted(complete["components"]) == sorted(BROWSER_FP_COMPONENTS)

    missing = layers(chrome_windows_session(drop=["env.intl"]))["browserFP"]
    assert missing["complete"] is False and missing["missing"] == ["env.intl"]
    assert missing["value"] != complete["value"]

    records = chrome_windows_session(drop=["audio.offline.compressor"])
    records.append(
        signal(
            "audio.offline.compressor",
            ok=False,
            err=("NotSupportedError", "OfflineAudioContext is not available"),
        )
    )
    failed = layers(records)["browserFP"]
    assert failed["components"]["audio.offline.compressor"] == "err:NotSupportedError"
    assert failed["complete"] is True


def test_device_fp_links_browsers_on_the_same_device() -> None:
    chrome = layers(chrome_windows_session())["deviceFP"]
    firefox_records = chrome_windows_session(
        {
            "env.navigator": navigator_raw(userAgent=FIREFOX_WIN_UA, vendor="", plugins=[]),
            "render.webgl-params": firefox_webgl_raw(),
            "env.screen": screen_raw(devicePixelRatio=1.25, availHeight=1040),
        },
        drop=["env.uach", "render.canvas2d"],
    )
    firefox = layers(firefox_records)["deviceFP"]
    assert firefox["value"] == chrome["value"]
    assert chrome["components"] == {
        "cores": 8,
        "cpuArch": "x86",
        "gpuVendor": "nvidia",
        "os": "windows",
        "screen": [1920, 1080, 24],
        "timeZone": "Asia/Seoul",
        "touchPoints": 0,
    }
    other_device = layers(chrome_windows_session(env_hardware={"hardwareConcurrency": 16}))
    assert other_device["deviceFP"]["value"] != chrome["value"]


def test_device_fp_v2_reads_ascii_only() -> None:
    digit = chr(0x663)  # which digits \d takes depends on Python's Unicode version
    odd = chrome_windows_session(env_navigator={"userAgent": f"Windows NT {digit}.{digit}"})
    for records, systems in ((chrome_windows_session(), ("windows", "windows")),
                             (odd, ("windows", None))):  # fmt: skip
        documents = [
            recompute(evidence(records), suite=suite).fingerprints
            for suite in ("derive-v1", "derive-v2")
        ]
        assert [d["algorithms"]["deviceFP"] for d in documents] == [
            "device-fp-v1",
            "device-fp-v2",
        ]
        found = [d["layers"]["deviceFP"]["components"] for d in documents]
        assert tuple(components.pop("os") for components in found) == systems
        assert found[0] == found[1]


def test_network_fp_uses_the_capture_server_values() -> None:
    absent = layers(chrome_windows_session())["networkFP"]
    assert absent["value"] is None and absent["complete"] is False
    present = layers(chrome_windows_session(), network=NETWORK_VALUES)["networkFP"]
    assert present["complete"] is True and present["value"] is not None
    assert sorted(present["components"]) == ["akamaiH2", "ja4", "p0f"]
    other = dict(NETWORK_VALUES, ja4="t13d1715h2_5b57614c22b0_3d5424432f57")
    assert layers(chrome_windows_session(), network=other)["networkFP"]["value"] != present["value"]


def test_network_fp_leaves_the_route_out_of_the_p0f_signature() -> None:
    """Review analysis-core-6: the same stack 12 or 15 hops away, behind MSS clamping or not."""
    near = layers(chrome_windows_session(), network=NETWORK_VALUES)["networkFP"]
    assert near["components"]["p0f"] == "4:128:0:*:mss*44,8:mss,nop,ws,nop,nop,sok:df,id+:0"
    far = dict(NETWORK_VALUES, p0f="4:113+15:0:1452:mss*44,8:mss,nop,ws,nop,nop,sok:df,id+:0")
    assert layers(chrome_windows_session(), network=far)["networkFP"]["value"] == near["value"]
    linux = dict(NETWORK_VALUES, p0f="4:52+12:0:1460:mss*44,7:mss,sok,ts,nop,ws:df,id+:0")
    assert layers(chrome_windows_session(), network=linux)["networkFP"]["value"] != near["value"]


@pytest.mark.parametrize(
    ("raw_sig", "stack"),
    [
        (
            "4:64+0:0:1460:mss*44,7:mss,sok,ts,nop,ws:df,id+:0",
            "4:64:0:*:mss*44,7:mss,sok,ts,nop,ws:df,id+:0",
        ),
        ("6:57+7:0:1440:mss*45,7:mss,sok,ts,nop,ws::0", "6:64:0:*:mss*45,7:mss,sok,ts,nop,ws::0"),
        ("4:250+5:0:1380:65535,6:mss,nop,ws:df:0", "4:255:0:*:65535,6:mss,nop,ws:df:0"),
        ("4:30+?:0:536:8192,0:mss::+", "4:32:0:*:8192,0:mss::+"),
        (
            "4:128:0:*:mss*44,8:mss,nop,ws,nop,nop,sok:df,id+:0",
            "4:128:0:*:mss*44,8:mss,nop,ws,nop,nop,sok:df,id+:0",
        ),
        ("4:64-:0:1460:mss*44,7:mss:df:0", "4:64-:0:*:mss*44,7:mss:df:0"),
        ("not a signature", "not a signature"),
    ],
)  # fmt: skip
def test_p0f_stack_signature(raw_sig: str, stack: str) -> None:
    assert p0f_stack_signature(raw_sig) == stack


def test_network_fp_does_not_depend_on_ja4_plus() -> None:
    """JA4T and JA4H need the optional JA4+ adapters, so they are not components."""
    with_plus = layers(chrome_windows_session(), network=NETWORK_VALUES)["networkFP"]
    without_plus = {k: v for k, v in NETWORK_VALUES.items() if k not in {"ja4t", "ja4h"}}
    assert layers(chrome_windows_session(), network=without_plus)["networkFP"] == with_plus
    # Behind a load balancer the SYN never reaches the capture server.
    no_syn = {k: v for k, v in without_plus.items() if k != "p0f"}
    partial = layers(chrome_windows_session(), network=no_syn)["networkFP"]
    assert partial["complete"] is False and partial["missing"] == ["p0f"]
    assert partial["value"] not in (None, with_plus["value"])


@pytest.mark.parametrize(
    ("raw", "arch"),
    [({"nanSignByte": 255}, "x86"), ({"architecture": 127}, "arm"), ({}, None), (None, None)],
)
def test_cpu_architecture_from_nan_sign(raw: object, arch: str | None) -> None:
    assert cpu_architecture(raw) == arch


def record(signal_id: str, raw: object, **kwargs: object) -> SignalResult:
    return SignalResult.from_dict(signal(signal_id, raw, **kwargs))


def test_screen_derivations() -> None:
    raw = screen_raw(availHeight=1032, availTop=0, availLeft=0, availWidth=1920)
    insets = compute_derivation("screen-insets-v1", record("env.screen", raw))
    assert insets == {"bottom": 48, "left": 0, "right": 0, "top": 0}
    safari = dict(raw, availLeft=None, availTop=None)
    assert compute_derivation("screen-insets-v1", record("env.screen", safari)) == {
        "bottom": None,
        "left": None,
        "right": None,
        "top": None,
    }
    chrome = compute_derivation("window-chrome-v1", record("env.screen", raw))
    assert chrome == {"height": 103, "width": 48}


@pytest.mark.parametrize(
    ("placement", "expected"),
    [
        # Review analysis-core-7: availLeft/availTop are desktop coordinates, not insets.
        ({"availLeft": 1920}, {"left": None, "right": None, "top": 0, "bottom": 48}),
        ({"availLeft": -1440}, {"left": None, "right": None, "top": 0, "bottom": 48}),
        ({"availTop": 1080}, {"left": 0, "right": 0, "top": None, "bottom": None}),
        (
            {"availLeft": 1920, "isExtended": True},
            dict.fromkeys(("left", "right", "top", "bottom")),
        ),
        ({"isExtended": True}, dict.fromkeys(("left", "right", "top", "bottom"))),
        (
            {"availLeft": 64, "availWidth": 1856},  # a taskbar on the left
            {"left": 64, "right": 0, "top": 0, "bottom": 48},
        ),
        ({"availWidth": 2000}, {"left": None, "right": None, "top": 0, "bottom": 48}),
    ],
)
def test_screen_insets_only_on_the_screen_at_the_desktop_origin(
    placement: dict[str, object], expected: dict[str, object]
) -> None:
    base = {"availHeight": 1032, "availTop": 0, "availLeft": 0, "availWidth": 1920}
    raw = screen_raw(**{**base, **placement})
    insets = compute_derivation("screen-insets-v1", record("env.screen", raw))
    assert insets == expected


THUMBMARK_RUNS_DIFFER = [
    {"name": "thumbmark", "run": run, "width": 280, "height": 20, "rgbaSha256": str(run) * 64}
    for run in range(3)
]


@pytest.mark.parametrize(
    ("kwargs", "overrides", "verdict"),
    [
        ({"runs": 2, "stable": True}, {}, "none"),
        ({"runs": 2, "stable": False}, {}, "per-call"),
        # W2 dropped the cross-site frame: seeded noise shows as stable runs off the known answer
        ({"runs": 2, "stable": True}, {"knownAnswerDeviation": 7}, "per-site"),
        ({"runs": 1}, {"knownAnswerDeviation": 7}, "per-site"),  # ThumbmarkJS's runs agree
        ({"runs": 1}, {"knownAnswerDeviation": 7, "variants": []}, "unknown"),  # a single render
        ({"runs": 2, "stable": True}, {"crossSiteDiffers": True}, "none"),
        ({"runs": 2, "stable": True}, {"knownAnswerDeviation": None}, "unknown"),
        ({"runs": 1}, {}, "none"),  # ThumbmarkJS's three runs agree
        ({"runs": 1}, {"variants": []}, "unknown"),
        ({"runs": 1}, {"variants": THUMBMARK_RUNS_DIFFER}, "per-call"),
    ],
)
def test_canvas_noise_verdicts(kwargs: dict, overrides: dict, verdict: str) -> None:
    rec = record("render.canvas2d", canvas_raw(**overrides), **kwargs)
    assert compute_derivation("canvas-noise-v1", rec) == verdict


def test_screen_derivations_ignore_geometry_no_browser_reports() -> None:
    """Review cross-payload-path-3: differences of unbounded values overflowed a double."""
    raw = screen_raw(width=1.7e308, availLeft=-1.7e308, availWidth=0, outerWidth=1.7e308)
    raw["innerWidth"] = -1.7e308
    session = chrome_windows_session({"env.screen": raw})
    derived = recompute(evidence(session)).fingerprints["derived"]["env.screen"]
    assert derived["taskbarInsets"]["value"]["left"] is None
    assert derived["taskbarInsets"]["value"]["right"] is None
    assert derived["browserChrome"]["value"]["width"] is None
    assert recompute(evidence(session)).files()  # canonical JSON accepts every number


def test_device_fp_ignores_screen_orientation() -> None:
    """Android reports screen width and height in the current orientation."""
    portrait = chrome_windows_session({"env.screen": screen_raw(width=412, height=915)})
    landscape = chrome_windows_session({"env.screen": screen_raw(width=915, height=412)})
    assert layers(portrait)["deviceFP"]["components"]["screen"][:2] == [915, 412]
    assert layers(landscape)["deviceFP"]["value"] == layers(portrait)["deviceFP"]["value"]


def test_derivations_check_their_signal_and_id() -> None:
    with pytest.raises(ValueError):
        compute_derivation("canvas-noise-v1", record("env.screen", screen_raw()))
    with pytest.raises(UnknownAlgorithmError):
        compute_derivation("made-up-v1", record("env.screen", screen_raw()))


def test_recompute_writes_registry_derivations() -> None:
    derived = recompute(evidence(chrome_windows_session())).fingerprints["derived"]
    assert derived["env.screen"]["taskbarInsets"]["algo"] == "screen-insets-v1"
    assert derived["render.canvas2d"]["noiseVerdict"] == {
        "algo": "canvas-noise-v1",
        "value": "none",
    }
