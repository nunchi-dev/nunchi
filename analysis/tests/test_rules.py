"""Every rule on synthetic fixtures: the consistent profile passes, one perturbation hits."""

from __future__ import annotations

import time
from dataclasses import replace
from typing import Any

import pytest
from synthetic import (
    CHROME_WIN_UA,
    CONSISTENT_NETWORK,
    CSS_PAGE,
    CSS_PROBE_ORIGINAL,
    CSS_PROBE_VECTORS,
    FIREFOX_WIN_UA,
    NETWORK_VALUES,
    PAGE_NONCE,
    SAFARI_MAC_UA,
    consistent_session,
    css_bits,
    css_probe_vector,
    dns_fetch,
    dns_query,
    dns_refused,
    evidence,
    firefox_webgl_raw,
    fonts_raw,
    resolver_network,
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
from nunchi_analysis.rules.reference import IPHONE_SIZES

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
    network: dict[str, Any] | None = None,
) -> dict[str, RuleResult]:
    client_records, server_records = consistent_session(client, server)
    records = [*client_records, *server_records, *extra]
    given = CONSISTENT_NETWORK if network is None else network
    ev = evidence(records, network=given, **CSS_PAGE)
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


FROZEN_INDICATOR_IDS = ["datacenter-ip", "anonymizer-ip", "tampered-getters"]


def test_the_rule_set_has_25_rules_and_3_indicators_with_frozen_ids() -> None:
    """Rule ids are public (visitor report, statistics) and frozen once on main."""
    rules = RULE_SETS["rules-v1"]
    refs = [f"R{n:02d}" for n in range(1, 26)] + ["I01", "I02", "I03"]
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
    in_header_block = {"headers": {"pseudoHeaderOrder": firefox_order}}  # W3's record
    assert run(server={"net.http2.frames": in_header_block})["R05"].status == "hit"
    # Review round 2, analysis-rules-verdicts-r2-2: a client chooses these names
    odd = [":method", ":", "", ":authority", 7, ":scheme", ":path"]
    result = run(server={"net.http2.frames": {"headers": {"pseudoHeaderOrder": odd}}})["R05"]
    assert (result.status, result.params["observed"]) == ("pass", "masp")
    empty = {"pseudoHeaderOrder": None, "headers": {"pseudoHeaderOrder": [":", ""]}}
    from_akamai = run(server={"net.http2.frames": empty})["R05"]
    assert from_akamai.status == "pass" and from_akamai.evidence[-1].signal == "network"


CHROME_IOS_DESKTOP_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) "
    "CriOS/143 Version/11.1.1 Safari/605.1.15"
)


def test_chrome_for_ios_in_desktop_mode_is_judged_as_webkit() -> None:
    """Review round 4, analysis-rules-verdicts-r4-1: the Chromium-documented desktop-site string
    (a Macintosh platform token with CriOS/<major>) still leaves through Apple's network stack."""
    navigator = {"userAgent": CHROME_IOS_DESKTOP_UA, "platform": "MacIntel"}
    webkit = {"headers": {"pseudoHeaderOrder": [":method", ":scheme", ":path", ":authority"]}}
    results = run(client={"env.navigator": navigator}, server={"net.http2.frames": webkit})
    assert results["R05"].status == "pass"
    assert results["R05"].params == {
        "engine": "webkit",
        "expected": ["msap", "mspa"],
        "observed": "mspa",
    }
    assert results["R03"].status == "skipped"  # the frozen Version/11.1.1 is no WebKit version
    assert results["R02"].status != "hit" and results["R04"].status != "hit"
    blink_order = run(client={"env.navigator": navigator})["R05"]
    assert (blink_order.status, blink_order.params["observed"]) == ("hit", "masp")


@pytest.mark.parametrize(
    "frames",
    [
        {"headers": {"pseudoHeaderOrder": []}},
        {"headers": {"pseudoHeaderOrder": [":", ""]}},
        {"headers": None},
    ],
    ids=["no-names", "no-letters", "no-header-block"],
)
def test_r05_without_any_order_is_skipped(frames: dict[str, Any]) -> None:
    """Review round 3, analysis-rules-verdicts-r3-1: W3 builds akamaiH2 from the same header
    block, so its pseudo-header part is empty too and R05 has nothing to compare."""
    network = {**CONSISTENT_NETWORK, "akamaiH2": "1:65536;2:0;4:6291456;6:262144|15663105|0|"}
    result = run(
        server={"net.http2.frames": {"pseudoHeaderOrder": None, **frames}}, network=network
    )
    assert (result["R05"].status, result["R05"].finding) == ("skipped", "missing-input")
    from_network = run(
        server={"net.http2.frames": {"pseudoHeaderOrder": None, "headers": None}},
        network=dict(CONSISTENT_NETWORK, akamaiH2="1:65536;4:131072;5:16384|12517377|0|m,p,a,s"),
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


ASN_HOSTING_LIST = {
    "field": "asnType",
    "value": "hosting",
    "name": "bad-asn-list.csv",
    "format": "csv",
    "sha256": "ef" * 32,
    "bytes": 52011,
    "updatedAt": "2026-11-30T00:00:00Z",
}


def test_r07_and_i01_evaluate_when_only_asn_lists_are_configured() -> None:
    """Review analysis-rules-verdicts-8: a null asnType after an ASN list was checked."""
    residential = {"hosting": None, "asnType": None, "asn": 64500, "sources": [ASN_HOSTING_LIST]}
    results = run(server={"net.tcp.syn": {"mss": 1360}, "net.ip.intel": residential})
    assert (results["I01"].status, results["I01"].params["hosting"]) == ("pass", False)
    assert results["R07"].status == "pass"
    cited = {c.path for c in results["I01"].evidence}
    assert {"/raw/asn", "/raw/sources"} <= cited
    unknown_asn = {**residential, "asn": None}  # the lookup itself failed
    assert run(server={"net.ip.intel": unknown_asn})["I01"].status == "skipped"
    other_list = {**residential, "sources": [{**ASN_HOSTING_LIST, "value": "isp"}]}
    assert run(server={"net.ip.intel": other_list})["I01"].status == "skipped"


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
    # Digits and letters of another script are no language tag's, and what they are depends on
    # the Unicode version of the Python that runs the rules.
    other = [["Accept-Language", f"ko-KR;q={chr(0x661)}, en;q=0.1"]]
    assert run(server={"net.http.headers": {"headers": other}})["R09"].params == {
        "httpPrimary": "en",
        "jsPrimary": "ko",
    }
    # Only a qvalue of RFC 9110 weighs a tag: NaN, for one, has no order (r14-1).
    for weight in ("nan", "inf", "-1", "1e0", "1_0", "0.1234", "1.5", "1.001", ".5", "+1", ""):
        for tags in (f"fr;q={weight},ko,de;q=0.5", f"de;q=0.5,ko;q=0.6,fr;q={weight}"):
            weighted = [["Accept-Language", tags]]
            found = run(server={"net.http.headers": {"headers": weighted}})["R09"]
            assert found.params["httpPrimary"] == "ko", (weight, tags)
    for weight, primary in (("0", "ko"), ("0.", "ko"), ("0.499", "ko"), ("0.501", "fr"),
                            ("1", "fr"), ("1.", "fr"), ("1.000", "fr")):  # fmt: skip
        weighted = [["Accept-Language", f"ko;q=0.5,fr;q={weight}"]]
        found = run(server={"net.http.headers": {"headers": weighted}})["R09"]
        assert found.params["httpPrimary"] == primary, weight
    strange = run(client={"env.navigator": {"languages": [f"{chr(0xC9)}-KR"]}})["R09"]
    assert strange.params["jsPrimary"] == chr(0xC9)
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
    # An IPv4-mapped address is the IPv4 one, whose text is the same on every Python (r15-4).
    mapped = [{"type": "srflx", "address": "::ffff:198.51.100.9"}]
    result = run(client={"media.ice": {"candidates": mapped}})["R10"]
    assert (result.status, result.params["srflx"]) == ("hit", ["198.51.100.9"])
    peer = run(
        client={"media.ice": {"candidates": candidates}},
        server={"net.ip.intel": {"ip": "::ffff:198.51.100.9"}},
    )["R10"]
    assert (peer.status, peer.params["httpIp"]) == ("pass", "198.51.100.9")


VISITOR_RESOLVER = resolver_network("198.51.100.0/24", "198.51.100.53", "KR")


def r11(**raw: Any) -> RuleResult:
    return run(server={"net.dns.resolver": raw})["R11"]


def test_r11_compares_the_resolver_country_with_the_ip_country() -> None:
    assert (run()["R11"].status, run()["R11"].params) == (
        "pass",
        {"ipCountry": "KR", "resolverCountry": "KR"},
    )
    abroad = r11(resolverNetworks=[resolver_network("198.51.100.0/24", "198.51.100.53", "us")])
    assert (abroad.status, abroad.finding) == ("hit", "dns-country-mismatch")
    assert abroad.params == {"ipCountry": "KR", "resolverCountry": "US"}
    assert [(c.signal, c.path, c.value) for c in abroad.evidence] == [
        ("net.dns.resolver", "/raw/observations/0/resolver", "198.51.100.53:39811"),
        ("net.dns.resolver", "/raw/resolverNetworks/0/country", "us"),
        ("net.ip.intel", "/raw/country", "KR"),
    ]


def test_r11_draws_no_conclusion_from_queries_of_several_resolvers() -> None:
    """W4 (net.dns.resolver, Exposure): the probe name travels in plaintext, so anyone who saw it
    can query it again from another network until the nonce closes."""
    observed = [dns_query(1), dns_fetch(2), dns_query(3, "192.0.2.77")]
    other = resolver_network("192.0.2.0/24", "192.0.2.77", "KR", asn=64999)
    result = r11(observations=observed, resolverNetworks=[VISITOR_RESOLVER, other])
    assert (result.status, result.finding) == ("skipped", "ambiguous-input")
    assert result.params == {"missing": ["one resolver (several-resolvers)"]}
    assert result.evidence[0].path == "/raw/observations/0/resolver"
    # Without IP data each network counts on its own.
    assert r11(observations=observed, resolverNetworks=None).finding == "ambiguous-input"
    # A public resolver asks from several egress networks of its own ASN: one operator.
    egress = resolver_network("192.0.2.0/24", "192.0.2.77", "kr")
    same_operator = r11(observations=observed, resolverNetworks=[VISITOR_RESOLVER, egress])
    assert (same_operator.status, same_operator.params["resolverCountry"]) == ("pass", "KR")
    abroad = resolver_network("192.0.2.0/24", "192.0.2.77", "US")
    two_countries = r11(observations=observed, resolverNetworks=[VISITOR_RESOLVER, abroad])
    assert (two_countries.status, two_countries.finding) == ("skipped", "missing-input")


def test_r11_decides_nothing_from_a_forged_client_subnet() -> None:
    """W4 server-probes round 5: an on-path observer can spoof a source address in the visitor
    resolver's /24 and win seq 1 with a forged EDNS Client Subnet. R11 decides from the network,
    its ASN and its country alone, which such a query cannot change, and cites no subnet."""
    spoofed = dns_query(1, "198.51.100.99", ecs="203.0.113.0/24")
    observed = [spoofed, dns_query(2, ecs="198.51.100.0/24"), dns_fetch(3)]
    result = r11(observations=observed, resolverNetworks=[VISITOR_RESOLVER])
    assert (result.status, result.params) == ("pass", {"ipCountry": "KR", "resolverCountry": "KR"})
    assert [c.path for c in result.evidence] == [
        "/raw/observations/0/resolver",
        "/raw/resolverNetworks/0/country",
        "/raw/country",
    ]
    abroad = resolver_network("198.51.100.0/24", "198.51.100.53", "US")
    hidden = r11(observations=observed, resolverNetworks=[abroad])
    assert (hidden.status, hidden.finding) == ("hit", "dns-country-mismatch")


def test_r11_gives_no_verdict_once_a_query_was_refused() -> None:
    """An observer who sees the probe name before the visitor's resolver asks can fill the nonce's
    budget or its 8-network cap from one operator, spoofing any ASN. The resolver's own query is
    then refused, and the one operator R11 sees is the observer's: no verdict, hit or pass."""
    observed = [dns_query(1), dns_fetch(2), dns_refused()]
    result = r11(observations=observed, resolverNetworks=[VISITOR_RESOLVER])
    assert (result.status, result.finding) == ("skipped", "ambiguous-input")
    assert result.params == {"missing": ["one resolver (refused)"]}
    abroad = resolver_network("198.51.100.0/24", "198.51.100.53", "US")
    assert r11(observations=observed, resolverNetworks=[abroad]).status == "skipped"


def test_r11_gives_no_verdict_once_dns_observations_were_dropped() -> None:
    """A session past its budgets loses later DNS observations, even a refused record, so the one
    operator R11 sees may not be the only one. Dropped observations of another kind change
    nothing."""
    client, server = consistent_session()

    def r11_with(dropped: dict[str, int]) -> RuleResult:
        ev = evidence([*client, *server], network=CONSISTENT_NETWORK, dropped=dropped)
        return {result.rule.ref: result for result in evaluate(ev)}["R11"]

    result = r11_with({"dns": 2})
    assert (result.status, result.finding) == ("skipped", "ambiguous-input")
    assert result.params == {"missing": ["one resolver (dropped)"]}
    assert r11_with({"stun": 9, "css-probes": 4}).status == "pass"


@pytest.mark.parametrize(
    ("observed", "reason"),
    [
        ([dns_query(1), dns_query(3)], "incomplete"),  # arrival 2 was not recorded
        ([dns_query(2), dns_fetch(3)], "incomplete"),  # the first arrival was not recorded
        ([dns_query(1), dns_query(1)], "incomplete"),  # numbered twice
        ([dns_fetch(1), dns_query(2)], "no-first-query"),  # the fetch came first
        ([{"type": "query", "seq": 1, "resolver": "198.51.100.53:53"}], "incomplete"),
    ],
)
def test_r11_needs_the_first_arrivals_of_the_probe(observed: list[Any], reason: str) -> None:
    result = r11(observations=observed)
    assert (result.status, result.finding) == ("skipped", "ambiguous-input")
    assert result.params == {"missing": [f"one resolver ({reason})"]}


def test_r11_reads_the_record_w4_writes() -> None:
    """W4's record has no IP data yet: the resolver's country is missing, not guessed."""
    w4 = r11(resolverNetworks=None)
    assert (w4.status, w4.finding) == ("skipped", "missing-input")
    assert w4.params == {"missing": ["net.dns.resolver/resolverNetworks country"]}
    fetch_only = r11(observations=[dns_fetch(1)])
    assert fetch_only.params == {"missing": ["resolver query"]}
    # The earlier proposal's resolverCountry is no field of the record.
    earlier = r11(observations=None, resolverNetworks=None, resolverCountry="US")
    assert (earlier.status, earlier.finding) == ("skipped", "missing-input")


def test_r01_takes_an_android_desktop_site() -> None:
    """An Android browser's desktop site claims Linux in the user agent, and a WebView with a
    user agent of its own still names Android in its UA-CH platform."""
    page = {"userAgent": ANDROID_DESKTOP_SITE_UA, "platform": "Linux armv81"}
    android = {"platform": "Android"}
    assert run(client={"env.navigator": page, "env.uach": android})["R01"].status == "pass"
    pc = {**page, "platform": "Linux x86_64"}
    elsewhere = run(client={"env.navigator": pc, "env.uach": android})["R01"]
    assert (elsewhere.status, elsewhere.params["source"]) == ("hit", "uach.platform")


def test_r16_takes_chromes_android_desktop_site() -> None:
    """Review analysis-rules-verdicts-r10-2: Chrome for Android's desktop site, which large
    tablets get by default, claims x86 in UA-CH whatever the CPU is. navigator.platform still
    names the ARM Linux it runs on."""
    arm = {"engine.math": {"nanSignByte": 127}, "env.navigator": {"platform": "Linux armv81"}}
    result = run(client=arm)["R16"]
    assert (result.status, result.finding) == ("pass", "android-desktop-site")
    assert result.params == {"claimed": "x86", "measured": "arm"}
    for platform in ("Linux x86_64", "Win32", "MacIntel"):
        client = {**arm, "env.navigator": {"platform": platform}}
        assert run(client=client)["R16"].finding == "cpu-arch-mismatch"


def test_r24_takes_any_number_of_events() -> None:
    """The counts are the client's: their sum must stay a JSON number, or the whole analysis of
    the session fails."""
    counts = {event: {"untrusted": 1.7e308} for event in ("keydown", "pointermove", "wheel")}
    result = run(client={"behavior.page-activity": {"eventCounts": counts}})["R24"]
    assert (result.status, result.params["untrustedTypes"]) == ("hit", sorted(counts))
    assert canonical_bytes(result.params)
    none = {
        event: {"untrusted": number} for event, number in (("keydown", -1.7e308), ("wheel", 0.5))
    }
    assert run(client={"behavior.page-activity": {"eventCounts": none}})["R24"].status == "pass"


def test_rules_know_ascii_digits_and_letters_only() -> None:
    """Review analysis-rules-verdicts-r13-4: which others there are depends on the Unicode version
    of the Python that runs the rules."""
    agent = f"Mozilla/5.0 (Windows NT {chr(0x663)}.{chr(0x663)}) Chrome/143.0 Safari/537.36"
    assert run(client={"env.navigator": {"userAgent": agent}})["R01"].status == "skipped"
    renderer = {"unmaskedRenderer": f"{chr(0xE9)}amd", "unmaskedVendor": "x"}
    webgl = run(client={"render.webgl-params": renderer})
    assert webgl["R13"].params["gpuVendor"] == "amd"
    adapters = [{"request": "default", "info": {"vendor": f"{chr(0xE9)}amd"}}]
    both = run(client={"render.webgl-params": renderer, "render.webgpu": {"adapters": adapters}})
    assert both["R14"].params["webgpuVendors"] == ["amd"]


def test_r12_values_differ_between_contexts() -> None:
    worker = signal("env.intl", {"timeZone": "Europe/Paris"}, ctx="worker")
    result = run(extra=[worker])["R12"]
    assert (result.status, result.finding) == ("hit", "context-mismatch")
    assert result.params == {"contexts": ["window", "worker"], "fields": ["timeZone"]}
    assert {(c.ctx, c.value) for c in result.evidence} >= {
        ("window", "Asia/Seoul"),
        ("worker", "Europe/Paris"),
    }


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


ANDROID_CHROME_UA = (
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/143.0.0.0 Mobile Safari/537.36"
)
ANDROID_DESKTOP_SITE_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/143.0.0.0 Safari/537.36"
)
WEBVIEW_UA = (
    "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UD1A.230803.041; wv) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.40 Mobile Safari/537.36"
)
IPAD_SAFARI_UA = (
    "Mozilla/5.0 (iPad; CPU OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
    "Version/18.6 Mobile/15E148 Safari/604.1"
)


def agent(text: str, platform: str, **fields: Any) -> dict[str, Any]:
    """The snapshot fields that follow a user agent. Safari has no userAgentData and no
    deviceMemory."""
    base = {"userAgent": text, "appVersion": text.removeprefix("Mozilla/"), "platform": platform}
    if "Safari/" in text and "Chrome/" not in text:
        base.update(uaBrands=None, uaPlatform=None, uaMobile=None, deviceMemory=None)
    return {**base, **fields}


SCOPES = {
    "worker": "[object DedicatedWorkerGlobalScope]",
    "sharedworker": "[object SharedWorkerGlobalScope]",
    "serviceworker": "[object ServiceWorkerGlobalScope]",
}


def r12(page: dict[str, Any], **others: dict[str, Any]) -> RuleResult:
    """R12 for a session whose window shows ``page`` and whose dedicated, shared and service
    workers show ``page`` with the fields of ``others``."""
    extra = [
        signal(
            "engine.context-consistency",
            snapshot(SCOPES[context], **{**page, **fields}),
            ctx="serviceworker" if context == "serviceworker" else "worker",
        )
        for context, fields in {"worker": {}, **others}.items()
    ]
    client = {
        "env.navigator": {"userAgent": page["userAgent"], "platform": page["platform"]},
        "engine.context-consistency": snapshot("[object Window]", **page),
    }
    return run(client=client, extra=extra)["R12"]


@pytest.mark.parametrize("device", ["iPad", "iPhone"])
def test_r12_takes_an_apple_device_asked_for_the_desktop_site(device: str) -> None:
    """Review analysis-rules-verdicts-r10-1: an iPad asks for desktop sites by default, and an
    iPhone on request. WebKit then gives the page and its frames MacIntel and the desktop user
    agent; its workers report the device (WebKit bug 330590). None of it is spoofed."""
    mac = agent(SAFARI_MAC_UA, "MacIntel")
    device_own = {"platform": device}
    own = agent(IPAD_SAFARI_UA.replace("iPad", device), device)
    result = r12(mac, worker=device_own, sharedworker=device_own, serviceworker=own)
    assert (result.status, result.finding) == ("pass", "consistent")
    # Anything else that differs still counts, and so does another platform than the device's.
    assert r12(mac, worker={**device_own, "languages": ["en-US"]}).params["fields"] == ["languages"]
    assert r12(mac, worker={"platform": "Win32"}).params["fields"] == ["platform"]


def test_r12_takes_androids_desktop_site_and_webviews() -> None:
    """Review analysis-rules-verdicts-r10-1: Chromium gives a shared or service worker the
    browser's own user agent, not the tab's. Chrome on Android's desktop site claims Linux, and a
    WebView may carry a user agent of its own, while those workers claim the Android browser."""
    android = agent(ANDROID_CHROME_UA, "Linux armv81", uaPlatform="Android", uaMobile=True)
    desktop = agent(ANDROID_DESKTOP_SITE_UA, "Linux armv81", uaPlatform="Linux")
    result = r12(desktop, sharedworker=android, serviceworker=android)
    assert (result.status, result.finding) == ("pass", "consistent")
    webview = agent(WEBVIEW_UA, "Linux armv81", uaPlatform="Android", uaMobile=True)
    app = {**webview, **agent(WEBVIEW_UA + " ShopApp/3.2", "Linux armv81")}
    assert r12(app, serviceworker=webview).status == "pass"
    # A dedicated worker is the page's: its user agent must be the page's.
    assert r12(desktop, worker=android).status == "hit"


def test_r12_still_catches_an_override_that_misses_the_workers() -> None:
    """Outside stock mobile browsers, a shared or service worker that shows another user agent
    than the page is the trace of an override that does not reach it."""
    windows = agent(CHROME_WIN_UA, "Win32")
    linux = agent(ANDROID_DESKTOP_SITE_UA, "Linux x86_64", uaPlatform="Linux")
    assert r12(windows, serviceworker=linux).params["fields"] == [
        "appVersion",
        "platform",
        "uaPlatform",
        "userAgent",
    ]
    android = agent(ANDROID_CHROME_UA, "Linux armv81", uaPlatform="Android", uaMobile=True)
    assert r12(windows, serviceworker=android).status == "hit"
    mac = agent(SAFARI_MAC_UA, "MacIntel")
    assert r12(mac, serviceworker=agent(SAFARI_MAC_UA, "Win32")).status == "hit"


def test_r12_takes_the_values_privacy_browsers_rewrite() -> None:
    """DuckDuckGo's browsers for Android and iOS rewrite hardwareConcurrency, deviceMemory and
    the colour depth in the page with JavaScript by default. Workers and a clean frame keep the
    device's own values, and on Android nothing in the user agent names DuckDuckGo."""
    page = agent(ANDROID_CHROME_UA, "Linux armv81", uaPlatform="Android", uaMobile=True)
    page.update(hardwareConcurrency=8, deviceMemory=4)
    device = {"hardwareConcurrency": 9, "deviceMemory": 8}
    result = r12(page, worker=device, sharedworker=device, serviceworker=device)
    assert (result.status, result.finding) == ("pass", "consistent")
    # With any other difference they count as before.
    mixed = r12(page, worker={**device, "languages": ["en-US"]})
    assert mixed.params["fields"] == ["deviceMemory", "hardwareConcurrency", "languages"]
    frame = ["navigator.deviceMemory", "navigator.hardwareConcurrency", "screen.colorDepth"]
    clean = run(client={"engine.lie-detection": {"cleanFrameMismatches": frame}})["R12"]
    assert clean.status == "pass"
    sized = {"cleanFrameMismatches": [*frame, "screen.width"]}
    assert run(client={"engine.lie-detection": sized})["R12"].finding == "clean-frame-mismatch"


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
    # Review analysis-rules-verdicts-7: agreeing runs off the known answer are seeded noise
    ka = run(client={"render.canvas2d": {"knownAnswerDeviation": 5}})["R18"]
    assert ka.params["indicators"] == ["canvas-known-answer-deviation"]
    assert ka.params["scope"] == "per-site"
    single = signal("render.canvas2d", {"variants": [], "knownAnswerDeviation": 5})
    records = [r for r in client if r["id"] != "render.canvas2d"] + server + [single]
    once = {r.rule.ref: r for r in evaluate(evidence(records))}["R18"]
    assert (once.status, once.params["scope"]) == ("hit", "unknown")  # one run: scope unknown
    cross = run(client={"render.canvas2d": {"crossSiteDiffers": True}})["R18"]
    assert cross.status == "pass"  # no longer read: the collector dropped the cross-site frame


def test_r19_screen_geometry() -> None:
    assert run(client={"env.screen": {"availHeight": 1200}})["R19"].status == "hit"
    assert run(client={"env.screen": {"outerWidth": 2500}})["R19"].status == "hit"
    maximized = run(client={"env.screen": {"outerWidth": 1936, "outerHeight": 1056}})["R19"]
    assert maximized.status == "pass"
    spanning = run(client={"env.screen": {"outerWidth": 3840, "isExtended": True}})["R19"]
    assert spanning.status == "pass"


IPHONE_15_UA = IPHONE_UA
IPHONE_7_UA = IPHONE_UA.replace("18_6", "15_8").replace("Version/18.6", "Version/15.6.6")
IPAD_CHROME_UA = (
    "Mozilla/5.0 (iPad; CPU OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
    "CriOS/143.0.0.0 Mobile/15E148 Safari/604.1"
)
ANDROID_TABLET_UA = (
    "Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/143.0.0.0 Safari/537.36"
)
IPHONE_15 = {"userAgent": IPHONE_15_UA, "platform": "iPhone"}
IPHONE_7 = {"userAgent": IPHONE_7_UA, "platform": "iPhone"}
IPAD_CHROME = {"userAgent": IPAD_CHROME_UA, "platform": "iPad"}
IPAD_AS_MAC = {"userAgent": SAFARI_MAC_UA, "platform": "MacIntel"}
ORIENTATIONS = [
    (kind, angle)
    for kind in ("portrait-primary", "landscape-primary", "landscape-secondary", None)
    for angle in (0, 90, 180, 270, None)
]


def screen(width: int, height: int, outer: tuple[int, int], kind: Any, angle: Any) -> dict:
    return {
        "width": width,
        "height": height,
        "availWidth": width,
        "availHeight": height,
        "outerWidth": outer[0],
        "outerHeight": outer[1],
        "orientationType": kind,
        "orientationAngle": angle,
    }


@pytest.mark.parametrize(("kind", "angle"), ORIENTATIONS)
@pytest.mark.parametrize(
    ("navigator", "hardware", "size", "outers"),
    [
        # iPhones and iPads keep the screen portrait; the window follows the rotation
        (IPHONE_15, {}, (393, 852), [(393, 852), (852, 393), (750, 393)]),
        (IPHONE_7, {}, (375, 667), [(375, 667), (667, 375)]),
        (IPAD_CHROME, {}, (820, 1180), [(820, 1180), (1180, 820)]),
        # iPadOS Safari asking for desktop sites: a Mac user agent with touch points
        (IPAD_AS_MAC, {"maxTouchPoints": 5}, (820, 1180), [(1180, 820)]),
    ],
    ids=["iphone-15", "iphone-7-ios-15", "ipad-chrome", "ipad-desktop-mode"],
)  # fmt: skip
def test_r19_apple_screens_stay_portrait_whatever_the_orientation_fields(
    navigator: dict, hardware: dict, size: tuple[int, int], outers: list, kind: Any, angle: Any
) -> None:
    """Review rounds 1 and 2, analysis-rules-verdicts-4: before iOS 16.4 there is no
    screen.orientation, so iPhones and iPads compare side for side."""
    for outer in outers:
        client = {
            "env.navigator": navigator,
            "env.hardware": hardware,
            "env.screen": screen(*size, outer, kind, angle),
        }
        assert run(client=client)["R19"].status == "pass", outer
    oversized = {**client, "env.screen": screen(*size, (2000, 2000), kind, angle)}
    result = run(client=oversized)["R19"]
    assert result.params == {"problems": ["outerLong>screenLong", "outerShort>screenShort"]}


@pytest.mark.parametrize(("kind", "angle"), ORIENTATIONS)
@pytest.mark.parametrize(
    ("navigator", "size", "outers"),
    [
        # Review round 2, analysis-rules-verdicts-r2-1: a tablet whose natural orientation is
        # landscape reports angle 90 or 270 in portrait, with the screen in portrait too
        ({"userAgent": ANDROID_TABLET_UA, "platform": "Linux aarch64"}, (800, 1280), [(800, 1232)]),
        ({"userAgent": ANDROID_TABLET_UA, "platform": "Linux aarch64"}, (1280, 800), [(1280, 752)]),
        # a desktop monitor rotated to portrait
        ({"userAgent": CHROME_WIN_UA, "platform": "Win32"}, (1080, 1920), [(1096, 1888)]),
    ],
    ids=["tablet-portrait", "tablet-landscape", "rotated-monitor"],
)  # fmt: skip
def test_r19_other_screens_follow_the_orientation(
    navigator: dict, size: tuple[int, int], outers: list, kind: Any, angle: Any
) -> None:
    for outer in outers:
        client = {"env.navigator": navigator, "env.screen": screen(*size, outer, kind, angle)}
        assert run(client=client)["R19"].status == "pass", outer
    taller = {"env.navigator": navigator, "env.screen": screen(*size, (size[0], 4000), kind, angle)}
    assert run(client=taller)["R19"].params == {"problems": ["outerHeight>height"]}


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


@pytest.mark.parametrize(
    ("family", "size"),
    [
        (family, size)
        for family, sizes in IPHONE_SIZES.items()
        for size in sizes
        if size is not None
    ],
)
def test_r20_every_iphone_size_standard_and_zoomed(family: str, size: tuple[int, int]) -> None:
    """Review analysis-rules-verdicts-3: Display Zoom sizes (320x693 above all) are genuine."""
    iphone = {"userAgent": IPHONE_UA, "platform": "iPhone"}
    for ratio in (2, 3):
        screen = {"width": size[0], "height": size[1], "devicePixelRatio": ratio}
        result = run(client={"env.navigator": iphone, "env.screen": screen})["R20"]
        assert result.status == "pass", (family, size, ratio)


def test_r20_calls_no_iphone_newer_than_its_table_impossible() -> None:
    """Main's decision, round 10: an ageing table must not produce hits. WebKit writes iOS 18.6
    or 18.7 as the system version since iOS 26; Safari's Version token tells the real one."""

    def r20(ua: str, width: int = 400) -> RuleResult:
        screen = {"width": width, "height": 852, "devicePixelRatio": 3}
        iphone = {"userAgent": ua, "platform": "iPhone"}
        return run(client={"env.navigator": iphone, "env.screen": screen})["R20"]

    web_view = IPHONE_UA.replace("Version/18.6 ", "").replace("Safari/604.1", "ExampleApp/7")
    newer = [
        IPHONE_UA.replace("Version/18.6", "Version/27.0"),
        IPHONE_UA.replace("18_6", "27_1").replace("Version/18.6", "CriOS/150.0.0.0"),
        web_view,  # does not tell its system version
    ]
    for ua in newer:
        unknown = r20(ua)
        assert (unknown.status, unknown.finding) == ("skipped", "no-reference"), ua
        assert unknown.params == {"missing": ["device model reference"]}
        assert r20(ua, 393).status == "pass"  # a screen the table holds is one all the same
    covered = [
        IPHONE_UA,
        IPHONE_UA.replace("Version/18.6", "Version/26.2"),
        web_view.replace("18_6", "17_5"),
    ]
    for ua in covered:
        assert r20(ua).status == "hit", ua
    assert r20(IPHONE_UA.replace("18_6", "9" * 5000 + "_1")).status == "hit"  # Version/18.6 tells


def test_r20_display_zoom_of_current_iphones() -> None:
    zoomed = {"width": 320, "height": 693, "devicePixelRatio": 3}
    iphone = {"userAgent": IPHONE_UA, "platform": "iPhone"}
    assert run(client={"env.navigator": iphone, "env.screen": zoomed})["R20"].status == "pass"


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
    headless_ua = CHROME_WIN_UA.replace("Chrome/", "HeadlessChrome/")
    headless = run(client={"env.navigator": {"userAgent": headless_ua}})["R23"]
    assert headless.params == {"indicators": ["headless-user-agent"], "token": "HeadlessChrome"}


def member(name: str, **found: Any) -> dict[str, Any]:
    """A member check of engine.lie-detection, native unless ``found`` says otherwise."""
    native = {"native": True, "shadowedOnInstance": False, "stackNamesExtension": False}
    return {"member": name, "present": True, **native, **found}


@pytest.mark.parametrize(
    "found", [{"native": False}, {"shadowedOnInstance": True}, {"stackNamesExtension": True}]
)
def test_i03_getters_replaced_by_javascript_are_no_automation(found: dict[str, Any]) -> None:
    """Main's decision, round 10: wrapping getters is what privacy browsers and extensions do.
    It feeds the privacy verdict as an info indicator of its own, and is no trace for R23."""
    members = [member("Navigator.prototype.languages", **found), member("Screen.prototype.width")]
    members.append(member("Navigator.prototype.deviceMemory", present=False, native=False))
    results = run(client={"engine.lie-detection": {"members": members}})
    result = results["I03"]
    assert (result.status, result.finding) == ("hit", "getters-replaced")
    assert result.params == {"tampered": ["Navigator.prototype.languages"]}
    assert (result.rule.severity, results["R23"].status) == ("info", "pass")


@pytest.mark.parametrize(
    "found", [{"native": False}, {"shadowedOnInstance": True}, {"stackNamesExtension": True}]
)
def test_r23_a_replaced_webdriver_getter_hides_automation(found: dict[str, Any]) -> None:
    """Main's decision, round 11: automation tools replace the getter on the prototype, where
    webdriverDefinition still reads "prototype", to hide webdriver. Privacy tools do not."""
    getter = member("Navigator.prototype.webdriver", **found)
    client = {
        "ext.automation": {"webdriver": False, "webdriverDefinition": "prototype"},
        "engine.lie-detection": {"members": [getter, member("Screen.prototype.width")]},
    }
    results = run(client=client)
    assert (results["R23"].status, results["R23"].finding) == ("hit", "automation-detected")
    assert results["R23"].params == {"indicators": ["webdriver-redefined"]}
    assert any(c.signal == "engine.lie-detection" for c in results["R23"].evidence)
    assert results["I03"].params == {"tampered": ["Navigator.prototype.webdriver"]}
    getter["present"] = False  # an engine without the property replaced nothing
    assert run(client=client)["R23"].status == "pass"


def test_i03_a_replaced_to_string_counts_and_missing_checks_skip() -> None:
    lies = {"members": [], "toStringNative": False}
    result = run(client={"engine.lie-detection": lies})["I03"]
    assert result.params == {"tampered": ["Function.prototype.toString"]}
    missing = run(client={"engine.lie-detection": {"members": None, "toStringNative": None}})
    assert missing["I03"].finding == "missing-input"
    assert run()["I03"].status == "pass"


def test_r23_takes_a_pages_polyfills_for_no_automation() -> None:
    """W1's marker list names the Node.js globals Buffer, emit and spawn, which a page's own
    polyfills define as well: web3 sites commonly set window.Buffer."""
    polyfilled = run(client={"ext.automation": {"globalMarkers": ["Buffer", "emit"]}})["R23"]
    assert polyfilled.status == "pass"
    driven = {"globalMarkers": ["Buffer", "__playwright__binding__"]}
    result = run(client={"ext.automation": driven})["R23"]
    assert result.params["markers"] == ["__playwright__binding__"]


def test_r24_bot_behaviour() -> None:
    counts = {"eventCounts": {"pointermove": {"trusted": 0, "untrusted": 40}}}
    result = run(client={"behavior.page-activity": counts})["R24"]
    assert result.status == "hit"
    assert result.params == {
        "indicators": ["untrusted-events"],
        "untrustedEvents": 40,
        "untrustedTypes": ["pointermove"],
    }
    keys = {"eventCounts": {"keydown": {"trusted": 0, "untrusted": 5}}}
    assert run(client={"behavior.page-activity": keys})["R24"].status == "hit"


def test_r24_ignores_programmatic_clicks() -> None:
    """Review analysis-rules-verdicts-5: element.click() dispatches an untrusted click."""
    download = {
        "eventCounts": {
            "pointerdown": {"trusted": 1, "untrusted": 0},
            "click": {"trusted": 1, "untrusted": 1},
            "dblclick": {"trusted": 0, "untrusted": 1},
        }
    }
    result = run(client={"behavior.page-activity": download})["R24"]
    assert (result.status, result.params["untrustedEvents"]) == ("pass", 0)
    rows = run(client={"behavior.pointer-dynamics": {"untrusted": 12}})["R24"]
    assert rows.status == "pass"  # pointer rows mix in click rows, so they are not read


def test_r25_css_probes_against_javascript() -> None:
    """Review analysis-rules-verdicts-6: the decoded bits are in derived/network.json."""
    assert run()["R25"].params == {"compared": ["pointer", "prefers-color-scheme"]}
    dark = {"media.prefers-color-scheme.light": False, "media.prefers-color-scheme.dark": True}
    network = {**CONSISTENT_NETWORK, "cssBits": css_bits({**dark, "media.pointer.fine": True})}
    result = run(network=network)["R25"]
    assert result.status == "hit"
    assert result.params == {
        "compared": ["pointer", "prefers-color-scheme"],
        "mismatched": ["prefers-color-scheme"],
    }
    assert [c.signal for c in result.evidence] == ["network", "css.media-queries"]
    for unusable in (
        css_bits(preload=True),
        css_bits(catalog="other"),
    ):
        skipped = run(network={**CONSISTENT_NETWORK, "cssBits": unusable})["R25"]
        assert skipped.status == "skipped"
    assert run(network=NETWORK_VALUES)["R25"].status == "skipped"  # no CSS probes


def test_the_css_probe_vectors_are_w4s_generated_ones() -> None:
    """The copy in tests/vectors is byte for byte the file W4's generator writes, so it cannot
    drift unnoticed. A checkout without the TypeScript packages has no original to compare."""
    if not CSS_PROBE_ORIGINAL.exists():
        pytest.skip(f"{CSS_PROBE_ORIGINAL} is not in this checkout")
    assert CSS_PROBE_VECTORS.read_bytes() == CSS_PROBE_ORIGINAL.read_bytes()


def test_r25_needs_only_the_control_of_the_media_probes() -> None:
    """W4's #20 added control.frame, the srcdoc frame of the scrollbar measurement, so
    controlsLoaded is false whenever that frame does not load: an extension or sanitizer removes
    iframes, or the SDK sends before the frame's hits arrive. The decoder leaves out only the
    probes whose own control did not load, and the media probes need control.background alone."""
    frame_missing = css_probe_vector("desktop-chromium-like-frame-missing")
    assert frame_missing["controlsLoaded"] is False
    result = run(network={**CONSISTENT_NETWORK, "cssBits": frame_missing})["R25"]
    assert (result.status, result.params) == (
        "pass",
        {"compared": ["hover", "pointer", "prefers-color-scheme"]},
    )
    dark = {**frame_missing["values"], "media.prefers-color-scheme.light": False}
    dark["media.prefers-color-scheme.dark"] = True
    spoofed = run(network={**CONSISTENT_NETWORK, "cssBits": {**frame_missing, "values": dark}})
    assert spoofed["R25"].params["mismatched"] == ["prefers-color-scheme"]
    # W4's frame-missing vector itself loaded no media probe, so the CSS side has no value to
    # compare; without control.background the decoder leaves the media probes out.
    nothing = {"missing": ["media features probed on both sides"]}
    for name in ("frame-missing", "two-intervals-without-control"):
        skipped = run(network={**CONSISTENT_NETWORK, "cssBits": css_probe_vector(name)})["R25"]
        assert (skipped.status, skipped.params) == ("skipped", nothing)


DARK_CSS = {
    **CONSISTENT_NETWORK,
    "cssBits": css_bits(
        {
            "media.prefers-color-scheme.light": False,
            "media.prefers-color-scheme.dark": True,
            "media.pointer.fine": True,
        }
    ),
}


def r25(network: dict[str, Any] = CONSISTENT_NETWORK, **given: Any) -> RuleResult:
    client, server = consistent_session()
    ev = evidence([*client, *server], network=network, **{**CSS_PAGE, **given})
    return {result.rule.ref: result for result in evaluate(ev)}["R25"]


def test_r25_gives_no_verdict_once_css_probes_were_dropped() -> None:
    """A CSS probe load the session's budgets dropped decodes as false, so what is left may be
    another page's state or hide a disagreement: neither a hit nor a pass can be trusted.
    Dropped observations of another kind change nothing."""
    for network in (CONSISTENT_NETWORK, DARK_CSS):
        result = r25(network, dropped={"css-probes": 1})
        assert (result.status, result.finding) == ("skipped", "ambiguous-input")
        assert result.params == {"missing": ["every CSS probe load (dropped)"]}
    assert r25(dropped={"dns": 3, "stun": 2}).status == "pass"
    assert r25(DARK_CSS, dropped={"dns": 3}).status == "hit"


def test_r25_compares_only_with_css_loads_of_the_same_page() -> None:
    """W3's contract review: a session can hold two pages and two states, as when the device
    turned to dark mode between them. When ingest refused the second page's CSS loads, because
    its nonce's probe window had ended, the decoded bits are the first page's, and JavaScript's
    answers the second's: no spoofing, and no verdict."""
    background = ("nunchi-css", 1, 0)
    first = {"n_first_page": frozenset({background})}
    missing = {"missing": ["CSS probe loads of the page that ran the media queries"]}
    for hits in (
        {},
        first,
        {**first, PAGE_NONCE: frozenset({("nunchi-css", 1, 1)})},  # control.font alone
        {**first, PAGE_NONCE: frozenset({("nunchi-css", 2, 0)})},  # another catalog version
    ):
        result = r25(DARK_CSS, css_hits=hits)
        assert (result.status, result.params) == ("skipped", missing)
    assert r25(DARK_CSS, css_hits=first, record_nonces={}).status == "skipped"
    both = {**first, PAGE_NONCE: frozenset({background})}
    assert r25(DARK_CSS, css_hits=both).status == "hit"
    assert r25(css_hits=both).status == "pass"


def test_r25_never_parses_client_strings() -> None:
    """Review analysis-rules-verdicts-2: a long query key cost cubic regex time."""
    long_key = "(a:" + " " * 200_000 + "b"
    matches = {"matches": {long_key: True, "(prefers-color-scheme: light)": True}}
    start = time.perf_counter()
    result = run(client={"css.media-queries": matches})["R25"]
    assert time.perf_counter() - start < 2.0
    assert result.status == "pass"


@pytest.mark.parametrize("digits", [4301, 7])
def test_long_user_agent_versions_never_raise(digits: int) -> None:
    """Same cause as analysis-metrics-matching-1, in the rules' version readers."""
    ua = CHROME_WIN_UA.replace("Chrome/143.0.0.0", "Chrome/" + "9" * digits + ".0")
    results = run(client={"env.navigator": {"userAgent": ua}})
    assert len(results) == 28


FORGED_WINDOW_RECORDS = {
    "net.ip.intel": {"hosting": False, "tor": False, "vpn": False, "country": "KR"},
    "net.tcp.syn": {"ttl": 128, "mss": 1460},
    "net.tls.clienthello": {
        "cipherSuites": [2570, 4865],
        "extensions": [6682, 0],
        "supportedGroups": [10794, 4588, 29],
    },
    "net.http.headers": {"headers": [["Accept-Language", "ko-KR,ko;q=0.9"]]},
}


def test_client_records_never_stand_in_for_server_captures() -> None:
    """Review analysis-rules-verdicts-1: forged ctx window net.* records change nothing."""
    bot = {
        "net.ip.intel": {"hosting": True, "tor": True, "vpn": True, "country": "DE"},
        "net.tcp.syn": {"ttl": 54, "mss": 1360},
        "net.tls.clienthello": {"cipherSuites": [4865, 4866], "supportedGroups": [29, 23]},
    }
    honest = run(server=bot)
    forged = run(
        server=bot,
        extra=[signal(sid, raw, ctx="window") for sid, raw in FORGED_WINDOW_RECORDS.items()],
    )
    assert statuses(forged) == statuses(honest)
    assert {ref for ref, s in statuses(honest).items() if s == "hit"} >= {"R06", "R07", "I01"}
    for result in forged.values():
        for citation in result.evidence:
            if citation.signal.startswith("net."):
                assert citation.ctx == "server", (result.rule.id, citation)


@pytest.mark.parametrize("junk", [None, 7, "text", [1, 2], {"nested": {"deep": [None]}}, True])
def test_malformed_raw_values_never_raise(junk: object) -> None:
    client, server = consistent_session()
    records = [dict(r, raw=junk) if r.get("ok") else r for r in [*client, *server]]
    results = evaluate(
        evidence(records, network={"akamaiH2": junk if isinstance(junk, str) else "x"})
    )
    assert len(results) == len(RULE_SETS["rules-v1"]) == 28
