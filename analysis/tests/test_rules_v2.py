"""Rule set rules-v2: rules-v1 unchanged, R26 to R50 and indicators I04 to I07, verdicts-v2."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
from findings import hit_findings
from synthetic import (
    CHROME_WIN_UA,
    CONSISTENT_NETWORK,
    CSS_PAGE,
    FIREFOX_WIN_UA,
    SAFARI_MAC_UA,
    consistent_session,
    evidence,
    firefox_webgl_raw,
    signal,
    snapshot,
)

from nunchi_analysis.rules import (
    LABELS,
    REFERENCE_V1,
    REFERENCE_V2,
    RULE_SETS,
    RuleResult,
    evaluate,
    rule_reference,
    verdicts,
)
from nunchi_analysis.rules.engine import Citation, hit
from nunchi_analysis.rules.verdicts import _RULE_VERDICT_V2, _SUMMARIES, LABELS_V2

ANDROID_UA = (
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/143.0.0.0 Mobile Safari/537.36"
)
IPHONE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like "
    "Gecko) Version/18.6 Mobile/15E148 Safari/604.1"
)
SEC_CH_UA = '"Google Chrome";v="143", "Chromium";v="143", "Not A(Brand";v="24"'
CHROME_HEADERS = [
    ["Host", "lab.example"],
    ["sec-ch-ua", SEC_CH_UA],
    ["sec-ch-ua-mobile", "?0"],
    ["sec-ch-ua-platform", '"Windows"'],
    ["User-Agent", CHROME_WIN_UA],
    ["Sec-Fetch-Site", "none"],
    ["Sec-Fetch-Mode", "navigate"],
    ["Sec-Fetch-Dest", "document"],
    ["Accept-Language", "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"],
]
FIREFOX_CLIENT: dict[str, dict[str, Any]] = {
    "env.navigator": {
        "userAgent": FIREFOX_WIN_UA,
        "appVersion": "5.0 (Windows)",
        "vendor": "",
        "productSub": "20100101",
        "oscpu": "Windows NT 10.0; Win64; x64",
    },
    "env.hardware": {"hardwareConcurrency": 8, "deviceMemory": None, "maxTouchPoints": 0},
}
FIREFOX_HEADERS = [
    ["Host", "lab.example"],
    ["User-Agent", FIREFOX_WIN_UA],
    ["Sec-Fetch-Dest", "document"],
    ["Sec-Fetch-Mode", "navigate"],
    ["Sec-Fetch-Site", "none"],
]

FIREFOX_AKAMAI_H2 = "1:65536;4:131072;5:16384|12517377|0|m,p,a,s"
PIXEL_ON_WINDOWS = {"model": "Pixel 9", "platform": "Windows"}
NO_GREASE_BRANDS = [
    {"brand": "Google Chrome", "version": "143"},
    {"brand": "Chromium", "version": "143"},
]

ADDED = [
    ("R26", "ua-vs-uach-brands"),
    ("R27", "uach-mobile-vs-ua"),
    ("R28", "sec-ch-ua-vs-js"),
    ("R29", "http-ua-vs-js-ua"),
    ("R30", "vendor-vs-engine"),
    ("R31", "product-sub-vs-engine"),
    ("R32", "oscpu-vs-engine"),
    ("R33", "chromium-apis-vs-engine"),
    ("R34", "touch-vs-mobile-ua"),
    ("R35", "pointer-vs-mobile-ua"),
    ("R36", "dpr-vs-css-resolution"),
    ("R37", "color-depth-vs-css"),
    ("R38", "headless-uach-brand"),
    ("R39", "h2-window-vs-engine"),
    ("R40", "tls-grease-vs-engine"),
    ("R41", "sec-fetch-missing"),
    ("R42", "client-hints-missing"),
    ("R43", "pdf-viewer-vs-plugins"),
    ("R44", "chrome-object-missing"),
    ("R45", "touch-points-vs-any-pointer"),
    ("R46", "orientation-vs-screen"),
    ("R47", "uach-model-vs-platform"),
    ("R48", "frozen-ua-tokens"),
    ("R49", "tcp-timestamps-vs-os"),
    ("R50", "uach-brand-versions"),
    ("I04", "standardized-values"),
    ("I05", "software-hints"),
    ("I06", "vm-rdp-emulator"),
    ("I07", "antidetect-signals"),
]


def _merge(base: dict[str, dict[str, Any]], extra: dict[str, dict[str, Any]] | None) -> None:
    for signal_id, override in (extra or {}).items():
        base[signal_id] = {**base.get(signal_id, {}), **override}


def run(
    client: dict[str, dict[str, Any]] | None = None,
    server: dict[str, dict[str, Any]] | None = None,
    *,
    headers: list[list[str]] | None = None,
    network: dict[str, Any] | None = None,
    drop: tuple[str, ...] = (),
    extra: list[dict[str, Any]] | None = None,
) -> dict[str, RuleResult]:
    servers: dict[str, dict[str, Any]] = {
        "net.http.headers": {"headers": CHROME_HEADERS if headers is None else headers}
    }
    _merge(servers, server)
    client_records, server_records = consistent_session(client, servers)
    records = [r for r in [*client_records, *server_records] if r["id"] not in drop]
    records.extend(extra or [])
    ev = evidence(
        records,
        network=CONSISTENT_NETWORK if network is None else network,
        **CSS_PAGE,
    )
    return {result.rule.ref: result for result in evaluate(ev, rule_set="rules-v2")}


def firefox(
    client: dict[str, dict[str, Any]] | None = None, **kwargs: Any
) -> dict[str, RuleResult]:
    merged = {key: dict(value) for key, value in FIREFOX_CLIENT.items()}
    _merge(merged, client)
    merged.setdefault("render.webgl-params", firefox_webgl_raw())
    kwargs.setdefault("drop", ("env.uach",))
    return run(merged, headers=kwargs.pop("headers", FIREFOX_HEADERS), **kwargs)


def test_rules_v2_keeps_rules_v1_and_adds_25_rules_and_4_indicators() -> None:
    v1, v2 = RULE_SETS["rules-v1"], RULE_SETS["rules-v2"]
    assert v2[:25] == v1[:25] and v2[-7:-4] == v1[-3:]
    added = [rule for rule in v2 if rule not in v1]
    assert [(rule.ref, rule.id) for rule in added] == ADDED
    assert all(rule.algo == f"rule-{rule.id}-v1" for rule in added)
    assert len([rule for rule in v2 if rule.ref.startswith("R")]) == 50
    assert len({rule.id for rule in v2}) == len(v2) == 57
    assert rule_reference("rules-v1") == "reference-v1"
    assert rule_reference("rules-v2") == "reference-v2"
    assert REFERENCE_V1.h2_window_increments == {} and REFERENCE_V1.rfp_cores == ()


def test_every_v2_rule_has_a_verdict_and_every_hit_finding_a_summary() -> None:
    from nunchi_analysis.rules.verdicts import _NO_VERDICT_V2

    for rule in RULE_SETS["rules-v2"]:
        assert rule.id in _RULE_VERDICT_V2 or rule.id in _NO_VERDICT_V2
    findings = set(hit_findings("catalog_v2.py"))
    assert findings <= set(_SUMMARIES)
    assert LABELS_V2[: len(LABELS) + 2] != LABELS and set(LABELS) < set(LABELS_V2)
    assert "remote-desktop" not in LABELS_V2 and "emulator" not in LABELS_V2
    assert LABELS_V2.index("firefox-rfp") == LABELS_V2.index("firefox-fpp") + 1


def test_the_consistent_chrome_profile_hits_no_new_rule() -> None:
    results = run()
    hits = {ref for ref, result in results.items() if result.status == "hit"}
    assert hits == set()
    assert results["I05"].finding == "no-hints"
    for ref in ("R26", "R27", "R28", "R29", "R30", "R31", "R39", "R41", "R42", "R48", "R50"):
        assert results[ref].status == "pass", ref


def test_the_consistent_firefox_profile_hits_no_new_rule() -> None:
    results = firefox()
    # The network records stay Chrome's (GREASE, the Chrome HTTP/2 window), so only the
    # client-side rules are checked here.
    for ref in ("R26", "R27", "R30", "R31", "R32", "R33", "R36", "R37", "R41", "R42", "R48"):
        assert results[ref].status != "hit", (ref, results[ref].finding)
    assert results["R32"].status == "pass" and results["R30"].status == "pass"
    assert results["R40"].finding == "gecko-with-grease"


@pytest.mark.parametrize(
    ("ref", "kwargs", "finding"),
    [
        ("R26", {"client": {"env.navigator": {"userAgent": CHROME_WIN_UA.replace("143", "141")}}},
         "uach-version-mismatch"),
        ("R27", {"client": {"env.uach": {"mobile": True}}}, "uach-mobile-mismatch"),
        ("R28", {"headers": [h if h[0] != "sec-ch-ua" else
                             ["sec-ch-ua", SEC_CH_UA.replace("Google Chrome", "Microsoft Edge")]
                             for h in CHROME_HEADERS]}, "sec-ch-ua-mismatch"),
        ("R29", {"headers": [h if h[0] != "User-Agent" else ["User-Agent", FIREFOX_WIN_UA]
                             for h in CHROME_HEADERS]}, "http-ua-differs"),
        ("R30", {"client": {"env.navigator": {"vendor": "Apple Computer, Inc."}}},
         "vendor-mismatch"),
        ("R31", {"client": {"env.navigator": {"productSub": "20100101"}}},
         "product-sub-mismatch"),
        ("R32", {"client": {"env.navigator": {"oscpu": "Windows NT 10.0; Win64; x64"}}},
         "oscpu-outside-gecko"),
        ("R36", {"client": {"css.media-queries": {"resolutionDppx": 1.5}}},
         "dpr-resolution-mismatch"),
        ("R37", {"client": {"css.media-queries": {"colorBits": 10}}}, "color-depth-mismatch"),
        ("R38", {"client": {"env.uach": {"brands": [
            {"brand": "HeadlessChrome", "version": "143"}, {"brand": "Chromium", "version": "143"},
            {"brand": "Not A(Brand", "version": "24"}]}}}, "headless-brand"),
        ("R39", {"network": {**CONSISTENT_NETWORK, "akamaiH2": FIREFOX_AKAMAI_H2}},
         "h2-window-mismatch"),
        ("R41", {"headers": [h for h in CHROME_HEADERS if not h[0].startswith("Sec-Fetch")]},
         "sec-fetch-missing"),
        ("R42", {"headers": [h for h in CHROME_HEADERS if not h[0].startswith("sec-ch-ua")]},
         "client-hints-missing"),
        ("R43", {"client": {"env.navigator": {"pdfViewerEnabled": True, "plugins": []}}},
         "pdf-plugins-mismatch"),
        ("R44", {"client": {"ext.automation": {"chromeKeys": None}}}, "chrome-object-missing"),
        ("R46", {"client": {"env.screen": {"orientationType": "portrait-primary"}}},
         "orientation-mismatch"),
        ("R47", {"client": {"env.uach": {"highEntropy": PIXEL_ON_WINDOWS}}},
         "model-outside-android"),
        ("R48", {"client": {"env.navigator": {"userAgent": CHROME_WIN_UA.replace(
            "143.0.0.0", "143.0.7499.40")}}}, "unreduced-user-agent"),
        ("R49", {"server": {"net.tcp.syn": {"optionKinds": [2, 4, 8, 1, 3]}}},
         "tcp-timestamps-on-windows"),
        ("R50", {"client": {"env.uach": {"brands": NO_GREASE_BRANDS}}},
         "no-grease-brand"),
    ],
)  # fmt: skip
def test_one_perturbation_hits_the_rule(ref: str, kwargs: dict[str, Any], finding: str) -> None:
    results = run(**kwargs)
    assert (results[ref].status, results[ref].finding) == ("hit", finding)
    assert results[ref].evidence


def test_engine_rules_on_firefox_and_safari() -> None:
    results = firefox({"env.hardware": {"deviceMemory": 8}})
    assert results["R33"].finding == "chromium-only-api"
    assert results["R33"].params["apis"] == ["deviceMemory"]
    assert firefox({"env.navigator": {"oscpu": "Linux x86_64"}})["R32"].finding == (
        "oscpu-os-mismatch"
    )
    # env.uach answers under a Firefox user agent: only Chromium has userAgentData.
    assert firefox(drop=())["R26"].finding == "uach-on-non-chromium"
    safari = run(
        {"env.navigator": {"userAgent": SAFARI_MAC_UA, "vendor": "Google Inc."}},
        headers=[["User-Agent", SAFARI_MAC_UA]],
    )
    assert safari["R30"].finding == "vendor-mismatch"
    assert safari["R39"].finding == "no-reference"


def test_mobile_user_agents_need_touch_and_a_coarse_pointer() -> None:
    phone = {"env.navigator": {"userAgent": ANDROID_UA}}
    results = run(phone, headers=[["User-Agent", ANDROID_UA]])
    assert results["R34"].finding == "mobile-without-touch"
    assert results["R35"].finding == "mobile-with-fine-pointer"
    touch = run(
        {**phone, "env.hardware": {"maxTouchPoints": 5},
         "css.media-queries": {"matches": {"(pointer: coarse)": True, "(pointer: fine)": False,
                                           "(any-pointer: coarse)": True}}},
        headers=[["User-Agent", ANDROID_UA]],
    )  # fmt: skip
    assert touch["R34"].status == touch["R35"].status == touch["R45"].status == "pass"
    desktop = run({"env.hardware": {"maxTouchPoints": 10}})
    assert desktop["R45"].status == "skipped"  # the profile does not query any-pointer
    no_coarse = run(
        {"env.hardware": {"maxTouchPoints": 10},
         "css.media-queries": {"matches": {"(any-pointer: coarse)": False}}}
    )  # fmt: skip
    assert no_coarse["R45"].finding == "touch-pointer-mismatch"
    iphone = run({"env.navigator": {"userAgent": IPHONE_UA},
                  "env.screen": {"orientationType": "landscape-primary", "width": 390,
                                 "height": 844}})  # fmt: skip
    assert iphone["R46"].finding == "not-applicable"


def test_tcp_timestamps_missing_under_a_unix_user_agent() -> None:
    mac = run(
        {"env.navigator": {"userAgent": SAFARI_MAC_UA}},
        headers=[["User-Agent", SAFARI_MAC_UA]],
    )
    assert mac["R49"].finding == "tcp-timestamps-missing"


def test_frozen_tokens_and_full_versions() -> None:
    android = ANDROID_UA.replace("Android 10; K", "Android 14; Pixel 8")
    results = run({"env.navigator": {"userAgent": android}}, headers=[["User-Agent", android]])
    assert results["R48"].params["tokens"] == ["platform"]
    webview = android.replace("Pixel 8)", "Pixel 8; wv)")
    assert run({"env.navigator": {"userAgent": webview}})["R48"].finding == "not-applicable"
    full = [
        {"brand": "Google Chrome", "version": "142.0.1.2"},
        {"brand": "Chromium", "version": "143.0.7499.40"},
        {"brand": "Not A(Brand", "version": "24.0.0.0"},
    ]
    mismatch = run({"env.uach": {"highEntropyExtra": {"fullVersionList": full}}})
    assert mismatch["R50"].finding == "full-version-mismatch"
    assert mismatch["R50"].params["brands"] == ["Google Chrome"]


ELECTRON_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Code/1.96.0 Chrome/128.0.6613.186 Electron/32.2.6 Safari/537.36"
)
WEBVIEW_UA = (
    "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Version/4.0 Chrome/116.0.5845.163 Mobile Safari/537.36"
)
CHROMIUM_ONLY_BRANDS = [
    {"brand": "Chromium", "version": "143"},
    {"brand": "Not A(Brand", "version": "24"},
]


def test_webviews_and_in_app_browsers_send_no_client_hints() -> None:
    """Android WebView, and the in-app browsers built on it, may send no Sec-CH-UA."""
    no_hints = [h for h in CHROME_HEADERS if not h[0].startswith("sec-ch-ua")]
    webview = run({"env.navigator": {"userAgent": WEBVIEW_UA}},
                  headers=[*no_hints, ["User-Agent", WEBVIEW_UA]])  # fmt: skip
    assert (webview["R42"].finding, webview["R42"].params["webview"]) == ("not-applicable", True)


def test_chromium_embedders_keep_the_full_version_and_may_lack_window_chrome() -> None:
    electron = run(
        {"env.navigator": {"userAgent": ELECTRON_UA}, "ext.automation": {"chromeKeys": None}},
        headers=[h if h[0] != "User-Agent" else ["User-Agent", ELECTRON_UA]
                 for h in CHROME_HEADERS],
    )  # fmt: skip
    for ref in ("R44", "R48"):
        assert electron[ref].finding == "not-applicable" and electron[ref].params["embedder"]
    # Brands that name Chromium alone are not an embedder: Playwright's Chromium names no product.
    plain = run(
        {"env.uach": {"brands": CHROMIUM_ONLY_BRANDS}, "ext.automation": {"chromeKeys": None}}
    )
    assert plain["R44"].finding == "chrome-object-missing"
    # Google Chrome itself still needs window.chrome.
    assert run({"ext.automation": {"chromeKeys": None}})["R44"].finding == "chrome-object-missing"


def test_pdf_viewer_rule_leaves_ios_and_brave_alone() -> None:
    no_plugins = {"pdfViewerEnabled": False}
    iphone = run({"env.navigator": {"userAgent": IPHONE_UA, "pdfViewerEnabled": True,
                                    "plugins": []}})  # fmt: skip
    assert iphone["R43"].params == {"uaOs": "ios"}
    brave = run({"env.navigator": no_plugins, "env.privacy-traces": {"brave": True}})
    assert brave["R43"].finding == "not-applicable" and brave["R43"].params["brave"]
    assert run({"env.navigator": no_plugins})["R43"].finding == "pdf-plugins-mismatch"


def test_a_hit_leaves_out_facts_that_are_missing() -> None:
    present = Citation("env.navigator", "window", "/raw/vendor", "Google Inc.")
    outcome = hit("finding", {}, None, present, None, present)
    assert outcome.evidence == (present,)


RFP_CLIENT: dict[str, dict[str, Any]] = {
    "env.navigator": {**FIREFOX_CLIENT["env.navigator"], "userAgent": FIREFOX_WIN_UA},
    "env.hardware": {"hardwareConcurrency": 4, "deviceMemory": None, "maxTouchPoints": 0},
    "env.screen": {
        "width": 1872, "height": 929, "availWidth": 1872, "availHeight": 929,
        "innerWidth": 1872, "innerHeight": 929,
    },
    "env.intl": {"timeZone": "UTC"},
    "render.webgl-params": {"renderer": "Mozilla", "debugRendererInfo": "skipped",
                            "unmaskedRenderer": None, "unmaskedVendor": None},
    "audio.speech-voices": {"voices": []},
}  # fmt: skip


def test_standardized_values_recognise_resist_fingerprinting() -> None:
    results = firefox(RFP_CLIENT)
    found = results["I04"]
    assert (found.status, found.finding) == ("hit", "rfp-standard-values")
    assert found.params["indicators"] == [
        "webgl-renderer-mozilla",
        "screen-is-viewport",
        "utc-timezone",
        "standard-core-count",
        "no-speech-voices",
    ]
    # A UTC Firefox with a real GPU and a normal screen is not resistFingerprinting.
    plain = firefox({"env.intl": {"timeZone": "UTC"}, "audio.speech-voices": {"voices": []}})
    assert plain["I04"].finding == "not-standardized"
    # Two standard values without a strong one are not enough either.
    assert firefox({**RFP_CLIENT, "render.webgl-params": {"renderer": "NVIDIA"},
                    "env.screen": {"availHeight": 900}})["I04"].status == "pass"  # fmt: skip
    assert run()["I04"].finding == "not-applicable"


def test_a_firefox_container_is_not_resist_fingerprinting() -> None:
    """A headless Firefox in a container has UTC, no voices and a window the size of its screen,
    but its renderer names the real (software) GPU: only "Mozilla" is resistFingerprinting's."""
    llvmpipe = "llvmpipe (LLVM 19.1.1, 256 bits)"
    webgl = {"renderer": llvmpipe, "unmaskedRenderer": llvmpipe}
    container = {**RFP_CLIENT, "render.webgl-params": webgl}
    found = firefox(container)["I04"]
    assert (found.status, found.finding) == ("pass", "not-standardized")
    assert len(found.params["indicators"]) == 4
    unknown = firefox({**RFP_CLIENT, "render.webgl-params": {"renderer": None}})["I04"]
    assert unknown.params == {"missing": ["render.webgl-params/renderer"]}
    # Other rules leave resistFingerprinting alone too.
    rfp = firefox(RFP_CLIENT)
    assert rfp["R36"].status == "pass" and rfp["R45"].finding == "not-applicable"


def test_rfp_core_count_follows_the_firefox_version() -> None:
    old = FIREFOX_WIN_UA.replace("145.0", "128.0")
    client = {**RFP_CLIENT, "env.navigator": {**RFP_CLIENT["env.navigator"], "userAgent": old},
              "env.hardware": {"hardwareConcurrency": 2}}  # fmt: skip
    assert "standard-core-count" in firefox(client)["I04"].params["indicators"]
    assert REFERENCE_V2.rfp_cores[0][0] == 143


def software_fonts() -> dict[str, Any]:
    fonts = {
        "MS Outlook": [[391, 55], [372, 55], [391, 55]],
        "HCR Batang": [[391, 55], [372, 55], [391, 55]],
        "Arial": [[391, 55], [372, 55], [391, 55]],
    }
    return {
        "probeSets": {
            "nunchi": {
                "method": "isolated-offset",
                "baseline": {"monospace": [384, 55], "sans-serif": [365, 55], "serif": [384, 55]},
                "fonts": fonts,
                "skipped": [],
            }
        }
    }


def test_software_hints_from_fonts() -> None:
    found = run({"render.fonts": software_fonts()})["I05"]
    assert found.finding == "software-detected"
    assert found.params == {
        "hints": ["hancom-office", "microsoft-office"],
        "fonts": ["HCR Batang", "MS Outlook"],
    }


def test_virtual_machines_remote_desktops_and_emulators() -> None:
    def renderer(text: str, **client: Any) -> RuleResult:
        params = {"render.webgl-params": {"unmaskedRenderer": text}}
        return run({**params, **client})["I06"]

    assert renderer("VMware SVGA 3D").params["kinds"] == ["virtual-machine"]
    assert renderer("virgl (Red Hat)").params["kinds"] == ["virtual-machine"]
    assert renderer("Microsoft Remote Display Adapter").params["kinds"] == ["remote-desktop"]
    emulator = renderer(
        "Android Emulator OpenGL ES Translator (Google SwiftShader)",
        **{"env.navigator": {"userAgent": ANDROID_UA}},
    )
    assert "emulator" in emulator.params["kinds"]
    assert run()["I06"].finding == "physical"


APPLE_ON_WINDOWS = {"render.webgl-params": {"unmaskedRenderer": (
    "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)")}}  # fmt: skip
PARIS_WORKER = signal("env.intl", {"timeZone": "Europe/Paris"}, ctx="worker")


def antidetect() -> dict[str, RuleResult]:
    """A Windows profile whose worker keeps another time zone and whose GPU is a Mac's."""
    return run(APPLE_ON_WINDOWS, extra=[PARIS_WORKER])


def test_antidetect_signals_need_two_deep_layers_with_a_high_contradiction() -> None:
    assert run()["I07"].params == {"layers": [], "rules": [], "evaluated": 13}
    found = antidetect()["I07"]
    assert found.finding == "layer-contradictions"
    assert found.params == {
        "layers": ["contexts", "gpu"],
        "rules": ["cross-context", "webgl-renderer-vs-ua", "webgpu-vs-webgl-vendor"],
    }
    assert found.evidence
    # One layer is not enough, and neither are the GPU and the fonts without a deep layer.
    assert run(APPLE_ON_WINDOWS)["I07"].finding == "consistent-layers"
    assert run(extra=[PARIS_WORKER])["I07"].finding == "consistent-layers"


def test_a_user_agent_override_is_not_an_antidetect_browser() -> None:
    """Two user-agent strings that disagree are a plain override, which an anti-detect browser
    does not leave."""
    override = run(
        {**APPLE_ON_WINDOWS, "env.navigator": {"vendor": "Apple Computer, Inc."}},
        headers=[h if h[0] != "User-Agent" else ["User-Agent", FIREFOX_WIN_UA]
                 for h in CHROME_HEADERS],
        extra=[PARIS_WORKER],
    )  # fmt: skip
    assert override["I07"].finding == "user-agent-override"
    assert override["I07"].params["overrides"] == ["http-ua-vs-js-ua", "vendor-vs-engine"]


def test_devtools_android_emulation_is_not_an_antidetect_browser() -> None:
    """DevTools device emulation sends the phone's user agent everywhere, keeps the desktop's
    fonts and GPU, and changes the workers, CSS and hardware hints with it."""
    phone = {"userAgent": ANDROID_UA, "appVersion": ANDROID_UA.removeprefix("Mozilla/"),
             "platform": "Linux armv81", "uaPlatform": "Android", "uaMobile": True}  # fmt: skip
    contexts = [
        signal("engine.context-consistency", snapshot(scope, **phone), ctx=ctx)
        for scope, ctx in (("[object Window]", "window"),
                           ("[object DedicatedWorkerGlobalScope]", "worker"))
    ]  # fmt: skip
    emulated = run(
        {"env.navigator": {"userAgent": ANDROID_UA, "platform": "Linux armv81"},
         "env.uach": {"mobile": True, "platform": "Android"}},
        headers=[h if h[0] != "User-Agent" else ["User-Agent", ANDROID_UA]
                 for h in CHROME_HEADERS],
        drop=("engine.context-consistency",),
        extra=contexts,
    )  # fmt: skip
    found = emulated["I07"]
    assert (found.status, found.finding) == ("pass", "consistent-layers")
    assert found.params["layers"] == ["gpu"]  # the desktop's Direct3D under Android


def _verdicts(results: dict[str, RuleResult], client: dict[str, Any] | None = None) -> Any:
    client_records, server_records = consistent_session(client, None)
    ev = evidence([*client_records, *server_records], network=CONSISTENT_NETWORK, **CSS_PAGE)
    return verdicts(list(results.values()), ev, "verdicts-v2")


def test_verdicts_v2_labels() -> None:
    rfp = firefox(RFP_CLIENT)
    found = _verdicts(rfp, {**RFP_CLIENT})
    assert "firefox-rfp" in found["privacy"]["labels"]
    assert found["privacy"]["outcome"] == "detected"
    vm = run({"render.webgl-params": {"unmaskedRenderer": "VMware SVGA 3D"}})
    assert _verdicts(vm)["bot"]["labels"] == ["virtual-machine"]
    assert "antidetect-browser" in _verdicts(antidetect())["spoofing"]["labels"]
    clean = _verdicts(run())
    assert [clean[name]["outcome"] for name in ("bot", "spoofing", "privacy")] == [
        "not-detected", "not-detected", "not-detected",
    ]  # fmt: skip
    # Installed software, remote desktops and emulators describe a visitor and feed no verdict.
    fonts = run({"render.fonts": software_fonts()})
    rdp = run({"render.webgl-params": {"unmaskedRenderer": "Microsoft Remote Display Adapter"}})
    for described in (_verdicts(fonts), _verdicts(rdp)):
        assert all(
            item["ruleId"] not in ("software-hints", "vm-rdp-emulator")
            for name in described for item in described[name]["evidence"]
        )  # fmt: skip
        assert described["bot"]["labels"] == []
    with pytest.raises(ValueError):
        verdicts([], evidence([]), "verdicts-v9")


DEMO_MESSAGES = Path(__file__).parents[2] / "packages" / "demo" / "src" / "i18n"


def _demo_keys(locale: str, block: str) -> set[str]:
    """The keys of one block of the demo's messages (``evidence:`` or ``labels:``)."""
    text = (DEMO_MESSAGES / f"{locale}.ts").read_text(encoding="utf-8")
    opening = re.search(rf"^( *){block}: \{{\n", text, flags=re.MULTILINE)
    assert opening is not None, block
    indent = len(opening.group(1))
    end = text.index("\n" + " " * indent + "}", opening.end())
    body = text[opening.end() : end]
    keys = re.findall(rf"^ {{{indent + 2}}}'?([a-z0-9-]+)'?:", body, flags=re.MULTILINE)
    return set(keys)


@pytest.mark.parametrize("locale", ["en", "ko"])
def test_the_demo_explains_every_finding_and_label(locale: str) -> None:
    findings = {*hit_findings("catalog.py"), *hit_findings("catalog_v2.py")}
    assert findings - _demo_keys(locale, "evidence") == set()
    assert set(LABELS_V2) - _demo_keys(locale, "labels") == set()
