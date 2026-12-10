"""Verdicts (verdicts-v1): outcomes, labels and evidence items of the visitor report."""

from __future__ import annotations

from typing import Any

from synthetic import (
    CHROME_WIN_UA,
    CONSISTENT_NETWORK,
    CSS_PAGE,
    FIREFOX_WIN_UA,
    SAFARI_MAC_UA,
    consistent_session,
    css_bits,
    evidence,
    uach_raw,
)

from nunchi_analysis.evidence import Evidence
from nunchi_analysis.rules import (
    LABELS,
    RULE_SETS,
    VERDICT_NAMES,
    Citation,
    Outcome,
    RuleResult,
    evaluate,
    evidence_item,
    evidence_signals,
    verdict_of,
    verdicts,
)

RULES = {rule.id: rule for rule in RULE_SETS["rules-v1"]}


def judge(
    client: dict[str, dict[str, Any]] | None = None,
    server: dict[str, dict[str, Any]] | None = None,
    network: dict[str, Any] | None = None,
) -> dict[str, Any]:
    client_records, server_records = consistent_session(client, server)
    records = [*client_records, *server_records]
    ev = evidence(records, network=network or CONSISTENT_NETWORK, **CSS_PAGE)
    return verdicts(evaluate(ev), ev)


def fake_hit(rule_id: str, finding: str, **params: Any) -> RuleResult:
    return RuleResult(RULES[rule_id], Outcome("hit", finding, params))


def outcomes(result: dict[str, Any]) -> dict[str, str]:
    return {name: result[name]["outcome"] for name in VERDICT_NAMES}


def test_every_rule_and_indicator_feeds_a_verdict() -> None:
    client_records, server_records = consistent_session()
    for result in evaluate(evidence([*client_records, *server_records])):
        assert verdict_of(result) in VERDICT_NAMES


def test_the_consistent_profile_is_not_detected_and_empty_evidence_is_unknown() -> None:
    clean = judge()
    assert outcomes(clean) == dict.fromkeys(VERDICT_NAMES, "not-detected")
    for name in VERDICT_NAMES:
        assert clean[name] == {
            "confidence": None,
            "evidence": [],
            "labels": [],
            "outcome": "not-detected",
        }
    empty = Evidence(session_id="s_empty")
    assert outcomes(verdicts(evaluate(empty), empty)) == dict.fromkeys(VERDICT_NAMES, "unknown")


def test_bot_and_spoofing_outcomes_follow_severity_thresholds() -> None:
    one_medium = judge(server={"net.tcp.syn": {"ttl": 54}})
    assert outcomes(one_medium)["spoofing"] == "suspected"
    one_high = judge(client={"env.navigator": {"platform": "MacIntel"}})
    assert outcomes(one_high)["spoofing"] == "detected"
    two_medium = judge(
        server={
            "net.tcp.syn": {"ttl": 54},
            "net.http.headers": {"headers": [["Accept-Language", "en-US,en;q=0.9"]]},
        }
    )
    assert outcomes(two_medium)["spoofing"] == "detected"
    client_records, server_records = consistent_session()
    ev = evidence([*client_records, *server_records], network=CONSISTENT_NETWORK, **CSS_PAGE)
    passes = [result for result in evaluate(ev) if result.rule.id not in {"ua-chrome-without-pq"}]
    one_low = verdicts([*passes, fake_hit("ua-chrome-without-pq", "pq-key-share-missing")], ev)
    assert one_low["spoofing"]["outcome"] == "not-detected"
    assert one_low["spoofing"]["evidence"][0]["finding"] == "pq-key-share-missing"
    two_low = [
        fake_hit("ua-chrome-without-pq", "pq-key-share-missing"),
        fake_hit("codecs-vs-os", "codec-impossible"),
    ]
    assert verdicts(two_low, ev)["spoofing"]["outcome"] == "suspected"
    assert verdicts(two_low, ev)["bot"]["outcome"] == "unknown"  # no bot rule evaluated


def test_privacy_is_detected_on_any_hit() -> None:
    noise = judge(client={"render.canvas2d": {"knownAnswerDeviation": 4}})  # runs agree
    assert noise["privacy"]["outcome"] == "detected"
    assert noise["privacy"]["evidence"][0]["summary"] == (
        "Canvas or audio output carries injected noise (per-site)."
    )


def test_network_labels_and_indicators() -> None:
    result = judge(server={"net.ip.intel": {"hosting": True, "vpn": True, "tor": True}})
    assert result["bot"]["labels"] == ["datacenter"]
    assert result["privacy"]["labels"] == ["vpn", "tor"]
    anonymizer = next(e for e in result["privacy"]["evidence"] if e["ruleId"] == "anonymizer-ip")
    assert anonymizer["finding"] == "tor-exit" and anonymizer["params"]["lists"] == ["tor", "vpn"]
    tunnel = judge(server={"net.tcp.syn": {"mss": 1360}, "net.ip.intel": {"hosting": True}})
    assert tunnel["privacy"]["labels"] == ["vpn"]  # small-mss-datacenter alone names a VPN


def test_automation_labels() -> None:
    headless = CHROME_WIN_UA.replace("Chrome/", "HeadlessChrome/")
    result = judge(client={"env.navigator": {"webdriver": True, "userAgent": headless}})
    assert result["bot"]["outcome"] == "detected"
    assert result["bot"]["labels"] == ["webdriver", "headless-chrome"]


def test_noise_labels_name_the_protection() -> None:
    # Review analysis-rules-verdicts-7: agreeing runs off the known answer are noise seeded per
    # site or session; the collector no longer reports crossSiteDiffers.
    per_site = {"render.canvas2d": {"knownAnswerDeviation": 4}}
    brave = judge(client={**per_site, "env.privacy-traces": {"brave": True}})
    assert brave["privacy"]["labels"] == ["brave-farbling"]
    firefox = judge(client={**per_site, "env.navigator": {"userAgent": FIREFOX_WIN_UA}})
    assert firefox["privacy"]["labels"] == ["firefox-fpp"]
    safari = judge(client={**per_site, "env.navigator": {"userAgent": SAFARI_MAC_UA}})
    assert "safari-afp" in safari["privacy"]["labels"]


def test_a_canvas_blocker_is_a_privacy_tool_not_a_bot() -> None:
    """Main's decision, round 10: a fingerprint-protection extension such as CanvasBlocker wraps
    the canvas, audio and layout methods and adds noise to what they return. Nothing is automated
    and no other browser is claimed."""
    wrapped = [
        {
            "member": f"{owner}.prototype.{name}",
            "present": True,
            "native": False,
            "shadowedOnInstance": False,
            "stackNamesExtension": True,
        }
        for owner, name in (
            ("HTMLCanvasElement", "toDataURL"),
            ("HTMLCanvasElement", "toBlob"),
            ("CanvasRenderingContext2D", "getImageData"),
            ("WebGLRenderingContext", "readPixels"),
            ("AudioBuffer", "getChannelData"),
            ("Element", "getBoundingClientRect"),
        )
    ]
    blocker = {"engine.lie-detection": {"members": wrapped}}
    expected = {"bot": "not-detected", "spoofing": "not-detected", "privacy": "detected"}
    assert outcomes(judge(client=blocker)) == expected
    noisy = judge(client={**blocker, "render.canvas2d": {"knownAnswerDeviation": 4}})
    assert outcomes(noisy) == expected
    assert [e["ruleId"] for e in noisy["privacy"]["evidence"]] == [
        "render-noise",
        "tampered-getters",
    ]
    assert all(noisy[name]["labels"] == [] for name in VERDICT_NAMES)


def test_two_high_spoofing_hits_name_an_anti_detect_browser() -> None:
    arm = {"highEntropy": dict(uach_raw()["highEntropy"], architecture="arm")}
    dark = {"media.prefers-color-scheme.light": False, "media.prefers-color-scheme.dark": True}
    network = {**CONSISTENT_NETWORK, "cssBits": css_bits(dark)}
    result = judge(client={"env.uach": arm}, network=network)
    assert result["spoofing"]["labels"] == ["antidetect-browser"]
    assert [e["ruleId"] for e in result["spoofing"]["evidence"]] == [
        "cpu-arch-vs-uach",
        "css-vs-js",
    ]
    # Review round 2, analysis-rules-verdicts-r2-3: the decoded bits are css.nojs-probes'
    css_vs_js = next(e for e in result["spoofing"]["evidence"] if e["ruleId"] == "css-vs-js")
    assert css_vs_js["signals"] == ["css.nojs-probes", "css.media-queries"]


def test_evidence_items_are_ordered_and_cite_registry_signals() -> None:
    result = judge(
        client={"env.navigator": {"platform": "MacIntel"}}, server={"net.tcp.syn": {"ttl": 54}}
    )
    items = result["spoofing"]["evidence"]
    assert [(e["severity"], e["ruleId"]) for e in items] == [
        ("high", "ua-vs-platform"),
        ("medium", "tcp-ttl-os-vs-ua"),
    ]
    assert set(items[0]) == {"finding", "params", "ruleId", "severity", "signals", "summary"}
    assert items[0]["signals"] == ["env.navigator"]
    assert items[1]["signals"] == ["env.navigator", "net.tcp.syn"]
    network = RuleResult(
        RULES["h2-order-vs-engine"],
        Outcome(
            "hit",
            "h2-pseudo-header-order",
            {},
            (
                Citation("network", None, "/akamaiH2", "x"),
                Citation("network", None, "/ja4", "y"),
                Citation("net.http2.frames", "server", "/raw/pseudoHeaderOrder", []),
            ),
        ),
    )
    assert evidence_signals(network) == ["net.http2.frames", "net.tls.clienthello"]
    assert evidence_item(network)["summary"].startswith("The HTTP/2 pseudo-header order")


def test_labels_are_the_documented_vocabulary() -> None:
    assert LABELS == (
        "webdriver",
        "headless-chrome",
        "datacenter",
        "vpn",
        "proxy",
        "tor",
        "brave-farbling",
        "firefox-fpp",
        "safari-afp",
        "antidetect-browser",
    )
