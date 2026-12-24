"""Verdicts (``verdicts-v1``, ``verdicts-v2``): the bot, spoofing and privacy summary of one
session's rule hits.

The visitor report shows three verdicts (``$defs/verdicts`` of the visitor-report schema,
docs/specs/visitor-report.md). Each verdict lists, as evidence items, the hits of the rules and
indicators assigned to it, derives an outcome from their severities and names the tools or
techniques the evidence points to (``labels``). ``confidence`` stays ``None``: a calibrated
confidence needs measured false-positive rates (plan §9 P3) and comes with a later version.

``verdicts-v2`` goes with rule set ``rules-v2``: it assigns R26 to R50 and ``standardized-values``
to a verdict, adds the label ``firefox-rfp`` (``standardized-values``, which then takes the place
of ``firefox-fpp``) and the label ``virtual-machine`` (``vm-rdp-emulator`` with that finding),
sets ``headless-chrome`` from ``headless-uach-brand`` and ``antidetect-browser`` from
``antidetect-signals`` too. ``software-hints`` feeds no verdict, and neither does
``vm-rdp-emulator`` when it finds only a remote desktop or an emulator: people work through
remote desktops, and Chrome on a phone whose GPU it blocks looks like one, so both describe the
environment, not a bot. Both stay in the rule results.
Outcomes and ordering are the same in both versions.

Outcomes:

- bot and spoofing: ``detected`` with a high hit or two medium hits; ``suspected`` with one medium
  hit or two low hits; ``not-detected`` when a rule of the verdict was evaluated; else ``unknown``.
- privacy: ``detected`` with any hit; ``not-detected`` when a rule was evaluated; else
  ``unknown``.

Evidence items are ordered by severity (high first), then ``ruleId``; labels follow the order of
the label table.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Final

from nunchi_analysis.evidence import Evidence
from nunchi_analysis.rules.engine import NETWORK, SEVERITIES, RuleContext, RuleResult

__all__ = [
    "LABELS",
    "LABELS_V2",
    "VERDICTS",
    "VERDICT_ALGOS",
    "VERDICT_NAMES",
    "evidence_item",
    "evidence_signals",
    "verdict_of",
    "verdicts",
]

VERDICTS: Final = "verdicts-v1"
VERDICTS_V2: Final = "verdicts-v2"
VERDICT_ALGOS: Final = (VERDICTS, VERDICTS_V2)
VERDICT_NAMES: Final = ("bot", "spoofing", "privacy")

_RULE_VERDICT: Final[Mapping[str, str]] = {
    "ua-vs-platform": "spoofing",
    "ua-vs-tls-client": "bot",
    "ua-version-vs-features": "spoofing",
    "ua-chrome-without-pq": "spoofing",
    "h2-order-vs-engine": "spoofing",
    "tcp-ttl-os-vs-ua": "spoofing",
    "small-mss-datacenter": "privacy",
    "timezone-vs-geoip": "privacy",
    "accept-language-vs-languages": "spoofing",
    "webrtc-ip-vs-http-ip": "privacy",
    "dns-country-vs-ip": "privacy",
    "cross-context": "spoofing",
    "webgl-renderer-vs-ua": "spoofing",
    "webgpu-vs-webgl-vendor": "spoofing",
    "fonts-vs-os": "spoofing",
    "cpu-arch-vs-uach": "spoofing",
    "math-vs-engine": "spoofing",
    "render-noise": "privacy",
    "screen-geometry": "spoofing",
    "screen-vs-device-model": "spoofing",
    "voices-vs-os": "spoofing",
    "codecs-vs-os": "spoofing",
    "automation-traces": "bot",
    "bot-behavior": "bot",
    "css-vs-js": "spoofing",
    "datacenter-ip": "bot",
    "anonymizer-ip": "privacy",
    "tampered-getters": "privacy",
}
"""Verdict each rule and indicator of ``rules-v1`` feeds."""

_RULE_VERDICT_V2: Final[Mapping[str, str]] = {
    **_RULE_VERDICT,
    "ua-vs-uach-brands": "spoofing",
    "uach-mobile-vs-ua": "spoofing",
    "sec-ch-ua-vs-js": "spoofing",
    "http-ua-vs-js-ua": "spoofing",
    "vendor-vs-engine": "spoofing",
    "product-sub-vs-engine": "spoofing",
    "oscpu-vs-engine": "spoofing",
    "chromium-apis-vs-engine": "spoofing",
    "touch-vs-mobile-ua": "spoofing",
    "pointer-vs-mobile-ua": "spoofing",
    "dpr-vs-css-resolution": "spoofing",
    "color-depth-vs-css": "spoofing",
    "headless-uach-brand": "bot",
    "h2-window-vs-engine": "spoofing",
    "tls-grease-vs-engine": "bot",
    "sec-fetch-missing": "bot",
    "client-hints-missing": "bot",
    "pdf-viewer-vs-plugins": "bot",
    "chrome-object-missing": "bot",
    "touch-points-vs-any-pointer": "spoofing",
    "orientation-vs-screen": "spoofing",
    "uach-model-vs-platform": "spoofing",
    "frozen-ua-tokens": "spoofing",
    "tcp-timestamps-vs-os": "spoofing",
    "uach-brand-versions": "spoofing",
    "standardized-values": "privacy",
    "vm-rdp-emulator": "bot",
    "antidetect-signals": "spoofing",
}
"""Verdict each rule and indicator of ``rules-v2`` feeds (``verdicts-v2``)."""

_NO_VERDICT_V2: Final = frozenset({"software-hints"})
"""Indicators of ``rules-v2`` that describe the device and feed no verdict."""

_NO_VERDICT_FINDINGS_V2: Final = frozenset({"remote-desktop", "emulator"})
"""Findings of ``vm-rdp-emulator`` that describe the environment and feed no verdict."""

_FINDING_VERDICT: Final[Mapping[str, str]] = {"software-renderer": "bot", "virtual-gpu": "bot"}
"""Findings that feed another verdict than their rule (``webgl-renderer-vs-ua``)."""

_EVALUATED_FOR: Final[Mapping[str, tuple[str, ...]]] = {
    "webgl-renderer-vs-ua": ("spoofing", "bot"),
}
"""Rules whose evaluation counts for more than one verdict."""

_NETWORK_SIGNALS: Final[Mapping[str, str]] = {
    "ja3": "net.tls.clienthello",
    "ja3n": "net.tls.clienthello",
    "ja4": "net.tls.clienthello",
    "peetprint": "net.tls.clienthello",
    "akamaiH2": "net.http2.frames",
    "ja4t": "net.tcp.syn",
    "p0f": "net.tcp.syn",
    "ja4h": "net.http.headers",
    "cssBits": "css.nojs-probes",
}
"""Registry signal of each network adapter output the capture server computes."""

_SUMMARIES: Final[Mapping[str, str]] = {
    "ua-os-vs-platform": "The operating system in the user agent differs from the platform.",
    "chromium-without-grease": "A Chromium user agent sent a TLS ClientHello without GREASE.",
    "ua-newer-than-features": "The claimed browser version is newer than its JavaScript built-ins.",
    "ua-older-than-features": "The claimed browser version is older than its JavaScript built-ins.",
    "pq-key-share-missing": "A recent Chromium did not offer the X25519MLKEM768 key exchange.",
    "h2-pseudo-header-order": "The HTTP/2 pseudo-header order belongs to another browser engine.",
    "tcp-ttl-mismatch": "OS implied by the TCP initial TTL differs from the user agent.",
    "tunnel-from-hosting": "Reduced TCP MSS from a hosting network.",
    "timezone-mismatch": "The browser time zone is not used in the country of the IP address.",
    "language-mismatch": "The primary language of Accept-Language differs from the browser's.",
    "srflx-differs": "WebRTC revealed another public address than the HTTP connection.",
    "dns-country-mismatch": "The DNS resolver is in another country than the IP address.",
    "context-mismatch": "Workers or frames report other values than the page.",
    "clean-frame-mismatch": "A fresh frame reports other values than the page.",
    "apple-gpu-off-apple": "An Apple GPU is reported outside Apple operating systems.",
    "direct3d-off-windows": "A Direct3D renderer is reported outside Windows.",
    "metal-off-apple": "A Metal renderer is reported outside Apple operating systems.",
    "virtual-gpu": "The WebGL renderer is the GPU of a virtual machine.",
    "software-renderer": "The WebGL renderer is a software rasterizer.",
    "gpu-vendor-mismatch": "WebGPU and WebGL report different GPU vendors.",
    "foreign-fonts": "Installed fonts belong to another operating system.",
    "cpu-arch-mismatch": "The measured CPU architecture differs from the UA-CH architecture.",
    "math-engine-mismatch": "Math results belong to another JavaScript engine.",
    "noise-detected": "Canvas or audio output carries injected noise.",
    "screen-geometry-impossible": "The screen and window sizes are geometrically impossible.",
    "device-geometry-impossible": "The screen size or pixel ratio does not fit the device model.",
    "apple-voices": "Apple speech voices are installed outside Apple operating systems.",
    "windows-voices": "Microsoft speech voices are installed outside Windows.",
    "codec-impossible": "Supported codecs are impossible on the claimed operating system.",
    "automation-detected": "The browser shows traces of automation.",
    "bot-behavior": "Input events were dispatched by script.",
    "css-js-mismatch": "CSS-only probes and JavaScript disagree on media features.",
    "hosting-asn": "The address belongs to a hosting network.",
    "tor-exit": "The address is a Tor exit node.",
    "vpn-list": "The address is on a list of VPN servers.",
    "proxy-list": "The address is on a list of proxy servers.",
    "getters-replaced": "JavaScript replaced native getters or methods of the browser.",
    # rules-v2
    "uach-on-non-chromium": "A non-Chromium user agent exposes Chromium's User-Agent Client Hints.",
    "uach-version-mismatch": "The Chromium version in the brands differs from the user agent.",
    "uach-mobile-mismatch": "The UA-CH mobile flag differs from the user agent.",
    "sec-ch-ua-mismatch": "The Sec-CH-UA header and JavaScript report different brands.",
    "http-ua-differs": "The User-Agent header differs from navigator.userAgent.",
    "vendor-mismatch": "navigator.vendor belongs to another browser engine.",
    "product-sub-mismatch": "navigator.productSub belongs to another browser engine.",
    "oscpu-outside-gecko": "navigator.oscpu, a Firefox-only property, exists in another browser.",
    "oscpu-os-mismatch": "navigator.oscpu names another operating system than the user agent.",
    "chromium-only-api": "Chromium-only APIs exist in a browser that claims another engine.",
    "mobile-without-touch": "A phone user agent reports no touch points.",
    "mobile-with-fine-pointer": "A phone user agent has a mouse as its primary pointer.",
    "dpr-resolution-mismatch": "devicePixelRatio differs from the CSS resolution.",
    "color-depth-mismatch": "screen.colorDepth differs from the CSS color depth.",
    "headless-brand": "The UA-CH brands name HeadlessChrome.",
    "h2-window-mismatch": "The HTTP/2 window update belongs to another browser engine.",
    "gecko-with-grease": "A Firefox user agent sent a TLS ClientHello with GREASE.",
    "sec-fetch-missing": "The navigation carried no Sec-Fetch metadata headers.",
    "client-hints-missing": "A Chromium user agent sent no Sec-CH-UA header.",
    "pdf-plugins-mismatch": "pdfViewerEnabled disagrees with the plugin list.",
    "chrome-object-missing": "Desktop Chrome has no window.chrome object.",
    "touch-pointer-mismatch": "Touch points disagree with the any-pointer media feature.",
    "orientation-mismatch": "The screen orientation contradicts the screen size.",
    "model-outside-android": "A UA-CH device model is reported outside Android.",
    "unreduced-user-agent": "A recent Chrome user agent lacks the reduced (frozen) tokens.",
    "tcp-timestamps-on-windows": "A Windows user agent sent TCP timestamps.",
    "tcp-timestamps-missing": "The TCP SYN lacks the timestamps its claimed OS sends.",
    "no-grease-brand": "The UA-CH brands lack Chromium's GREASE brand.",
    "full-version-mismatch": "UA-CH full versions disagree with the brands.",
    "rfp-standard-values": (
        "WebGL, screen, time zone, cores and voices match Firefox resistFingerprinting values."
    ),
    "software-detected": "Installed fonts name installed software.",
    "virtual-machine": "The graphics adapter is the virtual GPU of a virtual machine.",
    "remote-desktop": "The graphics adapter is a remote desktop's display adapter.",
    "emulator": "The graphics renderer is a phone emulator's.",
    "layer-contradictions": (
        "Two or more layers that anti-detect browsers rewrite contradict each other."
    ),
}
"""English display fallback per finding; interfaces localize by ``finding``."""

LABELS: Final = (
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
"""Label vocabulary of ``verdicts-v1``, in the order of the label table."""

LABELS_V2: Final = (
    *LABELS[:3],
    "virtual-machine",
    *LABELS[3:8],
    "firefox-rfp",
    *LABELS[8:],
)
"""Label vocabulary of ``verdicts-v2``: ``virtual-machine`` follows ``datacenter`` and
``firefox-rfp`` follows ``firefox-fpp``."""

_LABEL_VERDICT: Final[Mapping[str, str]] = {
    "webdriver": "bot",
    "headless-chrome": "bot",
    "datacenter": "bot",
    "virtual-machine": "bot",
    "vpn": "privacy",
    "proxy": "privacy",
    "tor": "privacy",
    "brave-farbling": "privacy",
    "firefox-fpp": "privacy",
    "firefox-rfp": "privacy",
    "safari-afp": "privacy",
    "antidetect-browser": "spoofing",
}

_ANTIDETECT_RULES: Final = frozenset(
    {"cross-context", "css-vs-js", "cpu-arch-vs-uach", "webgl-renderer-vs-ua"}
)
_RANK: Final = {severity: rank for rank, severity in enumerate(SEVERITIES)}


def verdict_of(result: RuleResult, algo: str = VERDICTS) -> str:
    """The verdict a hit feeds: by finding where a rule feeds two verdicts, else by rule."""
    table = _RULE_VERDICT_V2 if algo == VERDICTS_V2 else _RULE_VERDICT
    return _FINDING_VERDICT.get(result.finding) or table[result.rule.id]


def evidence_signals(result: RuleResult) -> list[str]:
    """Registry ids the result cites, in citation order; network adapter outputs map to the
    signal they are computed from (``ja4`` to ``net.tls.clienthello``)."""
    signals: list[str] = []
    for citation in result.evidence:
        signal = citation.signal
        if signal == NETWORK:
            signal = _NETWORK_SIGNALS.get(citation.path.lstrip("/").split("/")[0], "")
        if signal and signal not in signals:
            signals.append(signal)
    return signals


def _summary(result: RuleResult) -> str:
    text = _SUMMARIES.get(result.finding, f"{result.rule.title}.")
    scope = result.params.get("scope")
    if result.finding == "noise-detected" and isinstance(scope, str):
        text = f"{text[:-1]} ({scope})."
    return text


def evidence_item(result: RuleResult) -> dict[str, Any]:
    """A hit as the visitor report's evidence item (``$defs/evidence``)."""
    return {
        "finding": result.finding,
        "params": dict(result.params),
        "ruleId": result.rule.id,
        "severity": result.rule.severity,
        "signals": evidence_signals(result),
        "summary": _summary(result),
    }


def _outcome(name: str, hits: Sequence[RuleResult], evaluated: bool) -> str:
    if name == "privacy":
        if hits:
            return "detected"
    else:
        count = {severity: 0 for severity in SEVERITIES}
        for result in hits:
            count[result.rule.severity] += 1
        if count["high"] >= 1 or count["medium"] >= 2:
            return "detected"
        if count["medium"] == 1 or count["low"] >= 2:
            return "suspected"
    return "not-detected" if evaluated else "unknown"


def _string_list(value: Any) -> list[str]:
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


def _labels(hits: Sequence[RuleResult], evidence: Evidence, algo: str) -> set[str]:
    by_id = {result.rule.id: result for result in hits}
    labels: set[str] = set()
    automation = by_id.get("automation-traces")
    if automation is not None:
        indicators = _string_list(automation.params.get("indicators"))
        if "webdriver" in indicators:
            labels.add("webdriver")
        if "headless-user-agent" in indicators:
            labels.add("headless-chrome")
    v2 = algo == VERDICTS_V2
    if v2 and "headless-uach-brand" in by_id:
        labels.add("headless-chrome")
    environment = by_id.get("vm-rdp-emulator") if v2 else None
    if environment is not None and environment.finding == "virtual-machine":
        labels.add("virtual-machine")
    if v2 and "standardized-values" in by_id:
        # resistFingerprinting also randomizes canvas per site: firefox-fpp would say less.
        labels.add("firefox-rfp")
    if "datacenter-ip" in by_id:
        labels.add("datacenter")
    anonymizer = by_id.get("anonymizer-ip")
    lists = _string_list(anonymizer.params.get("lists")) if anonymizer is not None else []
    if "vpn" in lists or "small-mss-datacenter" in by_id:
        labels.add("vpn")
    if "proxy" in lists or "webrtc-ip-vs-http-ip" in by_id:
        labels.add("proxy")
    if "tor" in lists:
        labels.add("tor")
    noise = by_id.get("render-noise")
    if noise is not None:
        traces = evidence.raw("env.privacy-traces")
        if isinstance(traces, Mapping) and (
            traces.get("brave") is True or traces.get("isBrave") is True
        ):
            labels.add("brave-farbling")
        claimed = RuleContext(evidence, None).claimed_ua()
        engine = claimed[0].engine if claimed is not None else None
        if (
            engine == "gecko"
            and noise.params.get("scope") == "per-site"
            and "firefox-rfp" not in labels
        ):
            labels.add("firefox-fpp")
        if engine == "webkit":
            labels.add("safari-afp")
    anti_detect = [
        result
        for result in hits
        if result.rule.id in _ANTIDETECT_RULES
        and result.rule.severity == "high"
        and verdict_of(result, algo) == "spoofing"
    ]
    if len(anti_detect) >= 2 or (v2 and "antidetect-signals" in by_id):
        labels.add("antidetect-browser")
    return labels


def verdicts(
    results: Sequence[RuleResult], evidence: Evidence, algo: str = VERDICTS
) -> dict[str, Any]:
    """The ``{bot, spoofing, privacy}`` verdicts of one session (``verdicts-v1`` or
    ``verdicts-v2``, which needs the results of ``rules-v2``)."""
    if algo not in VERDICT_ALGOS:
        raise ValueError(f"unknown verdict algorithm {algo!r}")
    table = _RULE_VERDICT_V2 if algo == VERDICTS_V2 else _RULE_VERDICT
    vocabulary = LABELS_V2 if algo == VERDICTS_V2 else LABELS
    if algo == VERDICTS_V2:
        results = [
            result
            for result in results
            if result.rule.id not in _NO_VERDICT_V2
            and not (
                result.rule.id == "vm-rdp-emulator"
                and result.status == "hit"
                and result.finding in _NO_VERDICT_FINDINGS_V2
            )
        ]
    hits = [result for result in results if result.status == "hit"]
    evaluated = dict.fromkeys(VERDICT_NAMES, False)
    for result in results:
        if result.status != "skipped":
            for name in _EVALUATED_FOR.get(result.rule.id, (table[result.rule.id],)):
                evaluated[name] = True
    labels = _labels(hits, evidence, algo)
    out: dict[str, Any] = {}
    for name in VERDICT_NAMES:
        mine = sorted(
            (result for result in hits if verdict_of(result, algo) == name),
            key=lambda result: (-_RANK[result.rule.severity], result.rule.id),
        )
        out[name] = {
            "confidence": None,
            "evidence": [evidence_item(result) for result in mine],
            "labels": [
                label for label in vocabulary if label in labels and _LABEL_VERDICT[label] == name
            ],
            "outcome": _outcome(name, mine, evaluated[name]),
        }
    return out
