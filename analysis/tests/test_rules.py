"""Every rule on synthetic fixtures: the consistent profile passes, one perturbation hits."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

import pytest
from synthetic import (
    CHROME_WIN_UA,
    FIREFOX_WIN_UA,
    NETWORK_VALUES,
    SAFARI_MAC_UA,
    consistent_session,
    evidence,
    firefox_webgl_raw,
    fonts_raw,
    signal,
    snapshot,
    uach_raw,
    webgl_raw,
)

from nunchi_analysis.canonical import canonical_bytes, sha256_hex
from nunchi_analysis.evidence import Evidence
from nunchi_analysis.rules import (
    REFERENCE_V1,
    RULE_SETS,
    Reference,
    RuleResult,
    evaluate,
    explain,
)

IPHONE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like "
    "Gecko) Version/18.6 Mobile/15E148 Safari/604.1"
)


def run(
    client: dict[str, dict[str, Any]] | None = None,
    server: dict[str, dict[str, Any]] | None = None,
    *,
    extra: list[dict[str, Any]] = (),  # type: ignore[assignment]
    reference: Reference | None = None,
    network: dict[str, str] | None = None,
) -> dict[str, RuleResult]:
    client_records, server_records = consistent_session(client, server)
    records = [*client_records, *server_records, *extra]
    ev = evidence(records, network=NETWORK_VALUES if network is None else network)
    return {result.rule.ref: result for result in evaluate(ev, reference=reference)}


def statuses(results: dict[str, RuleResult]) -> dict[str, str]:
    return {rule_id: result.status for rule_id, result in results.items()}


FROZEN_RULE_IDS = [
    "ua-vs-platform",
    "ua-vs-tls-client",
    "ua-version-vs-features",
    "ua-chrome-without-pq",
    "h2-order-vs-engine",
    "tcp-ttl-os-vs-ua",
    "small-mss-datacenter",
    "timezone-vs-geoip",
    "accept-language-vs-languages",
    "webrtc-ip-vs-http-ip",
    "dns-country-vs-ip",
    "cross-context",
    "webgl-renderer-vs-ua",
    "webgpu-vs-webgl-vendor",
    "fonts-vs-os",
    "cpu-arch-vs-uach",
    "math-vs-engine",
    "render-noise",
    "screen-geometry",
    "screen-vs-device-model",
    "voices-vs-os",
    "codecs-vs-os",
    "automation-traces",
    "bot-behavior",
    "css-vs-js",
]


FROZEN_INDICATOR_IDS = ["datacenter-ip", "anonymizer-ip"]


def test_the_rule_set_has_25_rules_and_2_indicators_with_frozen_ids() -> None:
    """Rule ids are public (visitor report, statistics) and frozen once on main."""
    rules = RULE_SETS["rules-v1"]
    refs = [f"R{n:02d}" for n in range(1, 26)] + ["I01", "I02"]
    assert [rule.ref for rule in rules] == refs
    assert [rule.id for rule in rules] == FROZEN_RULE_IDS + FROZEN_INDICATOR_IDS
    assert all(rule.algo == f"rule-{rule.id}-v1" for rule in rules)


def test_the_consistent_profile_raises_no_hit() -> None:
    results = run()
    assert [r for r, s in statuses(results).items() if s == "hit"] == []
    # Rules whose reference tables are empty in reference-v1, or that do not apply, are skipped.
    assert {r for r, s in statuses(results).items() if s == "skipped"} == {"R17", "R20", "R22"}
    assert results["R17"].finding == "no-reference"


def test_empty_evidence_skips_every_rule() -> None:
    results = evaluate(Evidence(session_id="s_empty"))
    assert {result.status for result in results} == {"skipped"}
    assert all(result.params["missing"] for result in results)


def test_results_are_deterministic_and_explainable() -> None:
    first = [r.as_dict() for r in run().values()]
    second = [r.as_dict() for r in run().values()]
    assert canonical_bytes(first) == canonical_bytes(second)
    text = explain(run(client={"env.navigator": {"platform": "MacIntel"}})["R01"])
    assert text.startswith("R01 ") and "MacIntel" in text


def cited(result: RuleResult) -> dict[tuple[str, str], Any]:
    return {(c.signal, c.path): c.value for c in result.evidence}


def test_r01_ua_os_against_platform_and_uach() -> None:
    result = run(client={"env.navigator": {"platform": "MacIntel"}})["R01"]
    assert (result.status, result.finding) == ("hit", "ua-os-vs-platform")
    assert cited(result)[("env.navigator", "/raw/platform")] == "MacIntel"
    assert cited(result)[("env.navigator", "/raw/userAgent")] == CHROME_WIN_UA
    uach = run(client={"env.uach": {"platform": "macOS"}})["R01"]
    assert uach.status == "hit" and uach.params["source"] == "uach.platform"
    android = run(
        client={
            "env.navigator": {
                "userAgent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like "
                "Gecko) Chrome/143.0.0.0 Mobile Safari/537.36",
                "platform": "Linux armv8l",
            },
            "env.uach": {"platform": "Android"},
        }
    )["R01"]
    assert android.status == "pass"


def test_r02_chromium_without_grease() -> None:
    no_grease = {"cipherSuites": [4865, 4866, 4867], "extensions": [0, 23, 65281, 10, 11]}
    result = run(server={"net.tls.clienthello": no_grease})["R02"]
    assert (result.status, result.finding) == ("hit", "chromium-without-grease")
    assert ("net.tls.clienthello", "/raw/cipherSuites") in cited(result)
    safari = run(
        client={"env.navigator": {"userAgent": SAFARI_MAC_UA, "platform": "MacIntel"}},
        server={"net.tls.clienthello": no_grease},
    )["R02"]
    assert (safari.status, safari.finding) == ("pass", "not-applicable")


def test_r03_ua_version_against_es_features() -> None:
    client, _ = consistent_session()
    present = next(r for r in client if r["id"] == "engine.es-features")["raw"]["present"]
    without_try = {"present": [name for name in present if name != "Promise.try"]}
    newer = run(client={"engine.es-features": without_try})["R03"]
    assert (newer.status, newer.finding) == ("hit", "ua-newer-than-features")
    assert newer.params["absentFeature"] == "Promise.try" and newer.params["maxMajor"] == 127
    old_ua = CHROME_WIN_UA.replace("Chrome/143", "Chrome/120")
    older = run(client={"env.navigator": {"userAgent": old_ua}})["R03"]
    assert (older.status, older.finding) == ("hit", "ua-older-than-features")
    assert older.params["presentFeature"] == "RegExp.escape"
    close_ua = CHROME_WIN_UA.replace("Chrome/143", "Chrome/135")
    close = run(client={"env.navigator": {"userAgent": close_ua}})["R03"]
    assert close.status == "pass"  # one version apart is tolerated


def test_r04_post_quantum_key_share() -> None:
    result = run(server={"net.tls.clienthello": {"supportedGroups": [0x8A8A, 29, 23, 24]}})["R04"]
    assert (result.status, result.finding) == ("hit", "pq-key-share-missing")
    old = CHROME_WIN_UA.replace("Chrome/143", "Chrome/124")
    assert (
        run(
            client={"env.navigator": {"userAgent": old}},
            server={"net.tls.clienthello": {"supportedGroups": [29]}},
        )["R04"].finding
        == "not-applicable"
    )


def test_r05_http2_pseudo_header_order() -> None:
    firefox_order = [":method", ":path", ":authority", ":scheme"]
    result = run(server={"net.http2.frames": {"pseudoHeaderOrder": firefox_order}})["R05"]
    assert (result.status, result.params["observed"]) == ("hit", "mpas")
    from_network = run(
        server={"net.http2.frames": {"pseudoHeaderOrder": None}},
        network=dict(NETWORK_VALUES, akamaiH2="1:65536;4:131072;5:16384|12517377|0|m,p,a,s"),
    )["R05"]
    assert from_network.status == "hit"
    assert from_network.evidence[-1].signal == "network"


def test_r06_tcp_ttl_against_os() -> None:
    result = run(server={"net.tcp.syn": {"ttl": 52}})["R06"]
    assert (result.status, result.params["initialTtl"]) == ("hit", 64)
    assert result.params == {"initialTtl": 64, "tcpOs": "unix", "ttl": 52, "uaOs": "windows"}
    assert run(server={"net.tcp.syn": {"ttl": 128}})["R06"].status == "pass"


def test_r07_small_mss_from_hosting() -> None:
    hosting = {"hosting": True, "asOrg": "Example Cloud"}
    result = run(server={"net.tcp.syn": {"mss": 1360}, "net.ip.intel": hosting})["R07"]
    assert (result.status, result.finding) == ("hit", "tunnel-from-hosting")
    assert result.params == {"asOrg": "Example Cloud", "hosting": True, "mss": 1360}
    by_asn = run(server={"net.tcp.syn": {"mss": 1360}, "net.ip.intel": {"asnType": "hosting"}})
    assert by_asn["R07"].status == "hit" and by_asn["R07"].params["asnType"] == "hosting"
    residential = run(server={"net.tcp.syn": {"mss": 1360}})["R07"]  # hosting false
    assert (residential.status, residential.params["hosting"]) == ("pass", False)
    unknown = {"hosting": None, "asnType": None}
    assert run(server={"net.ip.intel": unknown})["R07"].status == "skipped"


def test_r08_time_zone_countries_against_the_ip_country() -> None:
    abroad = run(server={"net.ip.intel": {"country": "NL"}})["R08"]
    assert (abroad.status, abroad.finding) == ("hit", "timezone-mismatch")
    assert abroad.params == {
        "ipCountry": "NL",
        "timeZone": "Asia/Seoul",
        "timeZoneCountries": ["KR"],
    }
    assert run(server={"net.ip.intel": {"country": "kr"}})["R08"].status == "pass"
    legacy = run(
        client={"env.intl": {"timeZone": "Asia/Calcutta"}},
        server={"net.ip.intel": {"country": "IN"}},
    )["R08"]
    assert legacy.status == "pass"  # a link name resolves to its target's countries
    shared = run(
        client={"env.intl": {"timeZone": "Europe/Zurich"}},
        server={"net.ip.intel": {"country": "LI"}},
    )["R08"]
    assert shared.status == "pass" and shared.params["timeZoneCountries"] == ["CH", "DE", "LI"]
    utc = run(client={"env.intl": {"timeZone": "Etc/UTC"}})["R08"]
    assert (utc.status, utc.finding) == ("skipped", "no-reference")


def test_i01_datacenter_ip() -> None:
    hosting = run(server={"net.ip.intel": {"hosting": True, "asOrg": "Example Cloud"}})["I01"]
    assert (hosting.status, hosting.finding) == ("hit", "hosting-asn")
    assert hosting.params == {"asOrg": "Example Cloud", "hosting": True}
    assert run()["I01"].status == "pass"
    unknown = {"hosting": None, "asnType": None}
    assert run(server={"net.ip.intel": unknown})["I01"].status == "skipped"


def test_i02_anonymizer_ip_lists() -> None:
    both = run(server={"net.ip.intel": {"vpn": True, "proxy": True}})["I02"]
    assert (both.status, both.finding) == ("hit", "vpn-list")
    assert both.params == {"asOrg": "Example Telecom", "lists": ["proxy", "vpn"]}
    assert run(server={"net.ip.intel": {"tor": True, "vpn": True}})["I02"].finding == "tor-exit"
    clean = run()["I02"]  # tor list configured and clean; vpn and proxy lists not configured
    assert (clean.status, clean.params) == ("pass", {"checked": ["tor"]})
    assert run(server={"net.ip.intel": {"tor": None}})["I02"].status == "skipped"


def test_r09_accept_language_against_navigator_languages() -> None:
    headers = [["accept-language", "en-US,en;q=0.9"], ["user-agent", CHROME_WIN_UA]]
    result = run(server={"net.http.headers": {"headers": headers}})["R09"]
    assert result.status == "hit"
    assert result.params == {"httpPrimary": "en", "jsPrimary": "ko"}
    assert ("net.http.headers", "/raw/headers/0/1") in cited(result)
    weighted = [["Accept-Language", "en;q=0.1, ko-KR;q=0.9"]]
    assert run(server={"net.http.headers": {"headers": weighted}})["R09"].status == "pass"
    objects = [{"name": "Accept-Language", "value": "en-US,en;q=0.9"}]
    as_objects = run(server={"net.http.headers": {"headers": objects}})["R09"]
    assert (as_objects.status, as_objects.params["httpPrimary"]) == ("hit", "en")
    assert ("net.http.headers", "/raw/headers/0/value") in cited(as_objects)


def test_r10_webrtc_srflx_against_http_ip() -> None:
    candidates = [
        {"type": "srflx", "address": "198.51.100.9"},
        {"type": "srflx", "address": "2001:db8::1"},
    ]
    result = run(client={"media.ice": {"candidates": candidates}})["R10"]
    assert (result.status, result.params["srflx"]) == ("hit", ["198.51.100.9"])
    only_v6 = run(
        client={"media.ice": {"candidates": [{"type": "srflx", "address": "2001:db8::1"}]}}
    )
    assert only_v6["R10"].status == "skipped"


def test_r11_dns_resolver_country() -> None:
    assert run(server={"net.dns.resolver": {"resolverCountry": "US"}})["R11"].status == "hit"


def test_r12_values_differ_between_contexts() -> None:
    worker = signal("env.hardware", {"hardwareConcurrency": 4}, ctx="worker")
    result = run(extra=[worker])["R12"]
    assert (result.status, result.finding) == ("hit", "context-mismatch")
    assert result.params == {"contexts": ["window", "worker"], "fields": ["hardwareConcurrency"]}
    assert {(c.ctx, c.value) for c in result.evidence} >= {("window", 8), ("worker", 4)}


def test_r12_and_r23_catch_the_chromium_shared_worker_trace() -> None:
    """W1 lab finding: Playwright's user-agent override does not reach the SharedWorker."""
    headless = CHROME_WIN_UA.replace("Chrome/", "HeadlessChrome/")
    shared = signal(
        "engine.context-consistency",
        snapshot(
            "[object SharedWorkerGlobalScope]",
            userAgent=headless,
            appVersion=headless.removeprefix("Mozilla/"),
        ),
        ctx="worker",  # the SDK labels the shared worker run "worker"
    )
    results = run(extra=[shared])
    mismatch = results["R12"]
    assert mismatch.params == {
        "contexts": ["sharedworker", "window", "worker"],
        "fields": ["appVersion", "userAgent"],
    }
    assert any(c.ctx == "sharedworker" and c.value == headless for c in mismatch.evidence)
    traces = results["R23"]
    assert traces.params["indicators"] == ["headless-user-agent"]
    assert any(c.ctx == "sharedworker" for c in traces.evidence)


def test_r12_catches_the_firefox_service_worker_languages() -> None:
    """W1 lab finding: Firefox's ServiceWorker reports other languages than the window."""
    service = signal(
        "engine.context-consistency",
        snapshot("[object ServiceWorkerGlobalScope]", languages=["en-US", "en"], language="en-US"),
        ctx="serviceworker",
    )
    result = run(extra=[service])["R12"]
    assert result.params["fields"] == ["language", "languages"]
    assert "serviceworker" in result.params["contexts"]


def test_r12_catches_the_webkit_clean_frame_mismatch() -> None:
    """W1 lab finding: WebKit child frames escape the screen emulation of the page."""
    lies = {"cleanFrameMismatches": ["screen.height", "screen.width"]}
    result = run(client={"engine.lie-detection": lies})["R12"]
    assert (result.status, result.finding) == ("hit", "clean-frame-mismatch")
    assert result.params == {"fields": ["screen.height", "screen.width"]}
    assert result.evidence[0].path == "/raw/cleanFrameMismatches"


@pytest.mark.parametrize(
    ("renderer", "finding"),
    [
        ("ANGLE (Apple, ANGLE Metal Renderer: Apple M2)", "apple-gpu-off-apple"),
        ("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))", "software-renderer"),
        ("ANGLE (VMware, Inc., VMware SVGA 3D Direct3D11, D3D11)", "virtual-gpu"),
    ],
)
def test_r13_webgl_renderer(renderer: str, finding: str) -> None:
    raw = webgl_raw(unmaskedRenderer=renderer, unmaskedVendor="")
    result = run(client={"render.webgl-params": raw})["R13"]
    assert (result.status, result.finding) == ("hit", finding)
    assert result.params["renderer"] == renderer
    assert any(c.path == "/raw/unmaskedRenderer" for c in result.evidence)


def test_r13_reads_the_renderer_parameter_in_gecko() -> None:
    firefox_linux = {
        "userAgent": FIREFOX_WIN_UA.replace("Windows NT 10.0; Win64; x64", "X11; Linux x86_64"),
        "platform": "Linux x86_64",
    }
    raw = firefox_webgl_raw(
        "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)"
    )
    result = run(client={"env.navigator": firefox_linux, "render.webgl-params": raw})["R13"]
    assert (result.status, result.finding) == ("hit", "direct3d-off-windows")
    assert any(c.path == "/raw/renderer" for c in result.evidence)


def test_r13_direct3d_outside_windows() -> None:
    mac = {"userAgent": SAFARI_MAC_UA, "platform": "MacIntel"}
    result = run(client={"env.navigator": mac})["R13"]
    assert (result.status, result.finding) == ("hit", "direct3d-off-windows")


def test_r14_webgpu_vendor_against_webgl() -> None:
    def adapters(*infos: dict) -> dict:
        return {"adapters": [{"request": "default", "info": info, "error": None} for info in infos]}

    amd = {"vendor": "amd", "architecture": "rdna-3", "device": "", "description": ""}
    assert run(client={"render.webgpu": adapters(amd)})["R14"].status == "hit"
    brave = {"vendor": "", "architecture": "", "device": "", "description": ""}
    assert run(client={"render.webgpu": adapters(brave)})["R14"].status == "skipped"
    nvidia = {"vendor": "nvidia", "architecture": "ampere"}
    assert run(client={"render.webgpu": adapters(amd, nvidia)})["R14"].status == "pass"


def test_r15_fonts_of_another_os() -> None:
    probed = ["Arial", "Segoe UI", "Apple SD Gothic Neo"]
    swapped = fonts_raw(installed=["Arial", "Apple SD Gothic Neo"], probed=probed)
    result = run(client={"render.fonts": swapped})["R15"]
    assert result.status == "hit"
    assert result.params == {
        "missing": ["Segoe UI"],
        "uaOs": "windows",
        "unexpected": ["Apple SD Gothic Neo"],
    }
    core_missing = fonts_raw(installed=["Arial"], probed=probed)
    assert run(client={"render.fonts": core_missing})["R15"].status == "pass"


def test_r16_cpu_architecture() -> None:
    arm = {"highEntropy": dict(uach_raw()["highEntropy"], architecture="arm")}
    result = run(client={"env.uach": arm})["R16"]
    assert result.params == {"claimed": "arm", "measured": "x86"} and result.status == "hit"
    assert any(c.path == "/raw/highEntropy/architecture" for c in result.evidence)
    blocked = {"highEntropy": None, "highEntropyError": {"name": "NotAllowedError", "message": ""}}
    assert run(client={"env.uach": blocked})["R16"].status == "skipped"


def test_r17_math_signature_with_injected_reference() -> None:
    client, _ = consistent_session()
    results = next(r for r in client if r["id"] == "engine.math")["raw"]["results"]
    signature = sha256_hex(canonical_bytes(results))
    gecko = replace(REFERENCE_V1, math_signatures={signature: frozenset({"gecko"})})
    assert run(reference=gecko)["R17"].status == "hit"
    blink = replace(REFERENCE_V1, math_signatures={signature: frozenset({"blink"})})
    assert run(reference=blink)["R17"].status == "pass"


def test_r18_noise_injection() -> None:
    noisy_runs = [
        {"variants": [], "knownAnswerDeviation": 0},
        {"variants": [], "knownAnswerDeviation": 3},
    ]
    canvas = signal("render.canvas2d", noisy_runs[0], runs=2, stable=False, raw_runs=noisy_runs)
    client, server = consistent_session()
    records = [r for r in client if r["id"] != "render.canvas2d"] + server + [canvas]
    result = {r.rule.ref: r for r in evaluate(evidence(records))}["R18"]
    assert result.status == "hit" and "canvas-runs-differ" in result.params["indicators"]
    assert (result.params["scope"], result.params["runs"]) == ("per-call", 2)
    assert any(c.path == "/rawRuns" for c in result.evidence)
    ka = run(client={"render.canvas2d": {"knownAnswerDeviation": 5}})["R18"]
    assert ka.params["indicators"] == ["canvas-known-answer-deviation"]
    assert ka.params["scope"] == "unknown"
    cross = run(client={"render.canvas2d": {"crossSiteDiffers": True}})["R18"]
    assert cross.params["scope"] == "per-site"


def test_r19_screen_geometry() -> None:
    assert run(client={"env.screen": {"availHeight": 1200}})["R19"].status == "hit"
    assert run(client={"env.screen": {"outerWidth": 2500}})["R19"].status == "hit"
    maximized = run(client={"env.screen": {"outerWidth": 1936, "outerHeight": 1056}})["R19"]
    assert maximized.status == "pass"
    spanning = run(client={"env.screen": {"outerWidth": 3840, "isExtended": True}})["R19"]
    assert spanning.status == "pass"


def test_r20_iphone_geometry() -> None:
    iphone = {"userAgent": IPHONE_UA, "platform": "iPhone"}
    good = run(
        client={
            "env.navigator": iphone,
            "env.screen": {"width": 393, "height": 852, "devicePixelRatio": 3},
        }
    )
    assert good["R20"].status == "pass"
    bad = run(
        client={
            "env.navigator": iphone,
            "env.screen": {"width": 400, "height": 800, "devicePixelRatio": 3},
        }
    )
    assert (bad["R20"].status, bad["R20"].params["screen"]) == ("hit", [400, 800])


def test_r21_voices_of_another_os() -> None:
    apple = {
        "voices": [
            {
                "name": "Yuna",
                "lang": "ko-KR",
                "localService": True,
                "voiceURI": "com.apple.voice.compact.ko-KR.Yuna",
            }
        ]
    }
    assert run(client={"audio.speech-voices": apple})["R21"].finding == "apple-voices"
    mac = {"userAgent": SAFARI_MAC_UA, "platform": "MacIntel"}
    edge_online = {
        "voices": [
            {"name": "Microsoft SunHi Online (Natural)", "lang": "ko-KR", "localService": False}
        ]
    }
    assert (
        run(client={"env.navigator": mac, "audio.speech-voices": edge_online})["R21"].status
        == "pass"
    )


def test_r22_codecs_with_injected_reference() -> None:
    alac = 'audio/mp4; codecs="alac"'
    support = {"audio.codecs": {"canPlayType": {alac: "probably"}, "mediaSource": {alac: True}}}
    apple_only = replace(REFERENCE_V1, codec_os={alac: frozenset({"macos", "ios"})})
    result = run(client=support, reference=apple_only)["R22"]
    assert (result.status, result.params["impossible"]) == ("hit", [alac])
    assert run(client=support)["R22"].finding == "no-reference"


def test_r23_automation_traces() -> None:
    assert run(client={"env.navigator": {"webdriver": True}})["R23"].params["indicators"] == [
        "webdriver"
    ]
    markers = run(client={"ext.automation": {"globalMarkers": ["cdc_adoQpoasnfa76pfcZLmcfl"]}})
    assert markers["R23"].params["indicators"] == ["automation-globals"]
    assert markers["R23"].params["markers"] == ["cdc_adoQpoasnfa76pfcZLmcfl"]
    notifications = {"notificationPermission": "denied", "notificationQueryState": "prompt"}
    mismatch = run(client={"ext.automation": notifications})["R23"]
    assert mismatch.params["indicators"] == ["notification-permission-mismatch"]
    redefined = run(client={"ext.automation": {"webdriverDefinition": "own"}})["R23"]
    assert redefined.params["indicators"] == ["webdriver-redefined"]
    member = {
        "member": "get:Navigator.prototype.platform",
        "present": True,
        "native": False,
        "shadowedOnInstance": False,
        "stackNamesExtension": False,
    }
    lies = run(client={"engine.lie-detection": {"members": [member]}})["R23"]
    assert lies.params == {
        "indicators": ["tampered-getters"],
        "tampered": ["get:Navigator.prototype.platform"],
    }
    headless_ua = CHROME_WIN_UA.replace("Chrome/", "HeadlessChrome/")
    headless = run(client={"env.navigator": {"userAgent": headless_ua}})["R23"]
    assert headless.params == {"indicators": ["headless-user-agent"], "token": "HeadlessChrome"}


def test_r24_bot_behaviour() -> None:
    counts = {"eventCounts": {"click": {"trusted": 0, "untrusted": 3}}}
    result = run(client={"behavior.page-activity": counts})["R24"]
    assert (result.status, result.params["untrustedEvents"]) == ("hit", 3)
    pointer = run(client={"behavior.pointer-dynamics": {"untrusted": 12}})["R24"]
    assert pointer.params == {
        "indicators": ["untrusted-events"],
        "untrustedEvents": 0,
        "untrustedPointerRows": 12,
    }


def test_r25_css_probes_against_javascript() -> None:
    dark_css = {"values": {"scheme.light": False, "scheme.dark": True, "pointer.fine": True}}
    result = run(server={"css.nojs-probes": dark_css})["R25"]
    assert result.status == "hit"
    assert result.params == {
        "compared": ["pointer", "prefers-color-scheme"],
        "mismatched": ["prefers-color-scheme"],
    }
    preloaded = run(server={"css.nojs-probes": {"preload": True}})["R25"]
    assert preloaded.status == "skipped"


@pytest.mark.parametrize("junk", [None, 7, "text", [1, 2], {"nested": {"deep": [None]}}, True])
def test_malformed_raw_values_never_raise(junk: object) -> None:
    client, server = consistent_session()
    records = [dict(r, raw=junk) if r.get("ok") else r for r in [*client, *server]]
    results = evaluate(
        evidence(records, network={"akamaiH2": junk if isinstance(junk, str) else "x"})
    )
    assert len(results) == len(RULE_SETS["rules-v1"]) == 27
