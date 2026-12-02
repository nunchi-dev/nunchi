"""The 25 consistency rules of plan §5.7, version 1 (rule set ``rules-v1``).

Raw field names follow docs/proposals/W5-contract.md §5. Each rule cites the raw values it read.
Thresholds and reference data are part of the rule versions: changing them means new ids.
"""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Callable, Iterable, Mapping
from typing import Any, Final

from nunchi_analysis.canonical import canonical_bytes, sha256_hex
from nunchi_analysis.normalize import UserAgent, gpu_backend, gpu_vendor, is_grease
from nunchi_analysis.rules.engine import Citation, Fact, Outcome, Rule, RuleContext, hit, ok, skip
from nunchi_analysis.rules.reference import Reference

__all__ = ["RULES_V1"]

RULES_V1: list[Rule] = []

_APPLE_OS: Final = frozenset({"macos", "ios", "ipados"})
_CHROME_MAJOR: Final = re.compile(r"\b(?:Chrome|HeadlessChrome)/(\d+)")
_SAFARI_VERSION: Final = re.compile(r"\bVersion/(\d+)(?:\.(\d+))?")
_FIREFOX_MAJOR: Final = re.compile(r"\bFirefox/(\d+)")
X25519_MLKEM768: Final = 0x11EC
_HEADLESS_TOKEN: Final = "HeadlessChrome"


def rule(
    ref: str,
    rule_id: str,
    title: str,
    targets: Iterable[str],
    severity: str,
    inputs: Iterable[str],
) -> Callable[[Callable[[RuleContext], Outcome]], Callable[[RuleContext], Outcome]]:
    def decorate(check: Callable[[RuleContext], Outcome]) -> Callable[[RuleContext], Outcome]:
        RULES_V1.append(
            Rule(
                id=rule_id,
                ref=ref,
                algo=f"rule-{rule_id}-v1",
                title=title,
                targets=tuple(targets),
                severity=severity,
                inputs=tuple(inputs),
                check=check,
            )
        )
        return check

    return decorate


def _ref(ctx: RuleContext) -> Reference:
    return ctx.reference


def _text(fact: Fact | None) -> str | None:
    return fact.value if fact is not None and isinstance(fact.value, str) else None


def _number(fact: Fact | None) -> float | None:
    if fact is None or isinstance(fact.value, bool) or not isinstance(fact.value, (int, float)):
        return None
    return float(fact.value)


def _platform_families(platform: str) -> frozenset[str] | None:
    """OS families a ``navigator.platform`` value is compatible with (``None``: uninformative)."""
    value = platform.strip()
    if value.startswith("Win"):
        return frozenset({"windows"})
    if value.startswith("Mac"):
        return frozenset({"macos"})
    if value.startswith("iPad"):
        return frozenset({"ipados"})
    if value.startswith(("iPhone", "iPod")):
        return frozenset({"ios"})
    if value.startswith("Linux") or value == "Android":
        return frozenset({"linux", "android", "chromeos"})
    return None


_UACH_PLATFORMS: Final = {
    "windows": "windows",
    "macos": "macos",
    "linux": "linux",
    "android": "android",
    "chrome os": "chromeos",
    "chromeos": "chromeos",
    "ios": "ios",
}


# ── R01 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R01",
    "ua-vs-platform",
    "User-agent OS differs from navigator.platform or UA-CH platform",
    ("ua-spoofing",),
    "high",
    ("env.navigator", "env.uach"),
)
def _r01(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    if claimed is None or claimed[0].os is None:
        return skip(["env.navigator/userAgent"])
    ua, ua_fact = claimed
    platform = ctx.fact("env.navigator", "platform")
    uach = ctx.fact("env.uach", "platform")
    checked = False
    platform_text = _text(platform)
    if platform_text and (families := _platform_families(platform_text)) is not None:
        checked = True
        if ua.os not in families:
            return hit(
                "ua-os-vs-platform",
                {
                    "uaOs": ua.os,
                    "platformOs": sorted(families),
                    "source": "navigator.platform",
                },
                ua_fact,
                platform,
            )
    uach_text = _text(uach)
    if uach_text and (family := _UACH_PLATFORMS.get(uach_text.strip().lower())) is not None:
        checked = True
        if family != ua.os:
            return hit(
                "ua-os-vs-platform",
                {"uaOs": ua.os, "platformOs": [family], "source": "uach.platform"},
                ua_fact,
                uach,
            )
    if not checked:
        return skip(["env.navigator/platform", "env.uach/platform"], ua_fact)
    return ok("consistent", {"uaOs": ua.os}, ua_fact, platform, uach)


# ── R02 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R02",
    "ua-vs-tls-client",
    "User agent claims Chromium but the TLS stack does not",
    ("automation", "spoofing"),
    "high",
    ("env.navigator", "net.tls.clienthello"),
)
def _r02(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    ciphers = ctx.fact("net.tls.clienthello", "cipherSuites")
    extensions = ctx.fact("net.tls.clienthello", "extensions")
    if claimed is None or (ciphers is None and extensions is None):
        return skip(["env.navigator/userAgent", "net.tls.clienthello/cipherSuites"])
    ua, ua_fact = claimed
    if not ua.chromium:
        return ok("not-applicable", {"uaBrowser": ua.browser}, ua_fact)
    codes = [
        code
        for fact in (ciphers, extensions)
        if fact is not None and isinstance(fact.value, list)
        for code in fact.value
    ]
    if any(is_grease(code) for code in codes):
        return ok("grease-present", {"uaBrowser": ua.browser}, ua_fact, ciphers, extensions)
    return hit(
        "chromium-without-grease",
        {"uaBrowser": ua.browser},
        ua_fact,
        ciphers,
        extensions,
        ctx.network("ja4"),
    )


def _engine_version(ua: UserAgent, ua_text: str) -> tuple[str, int, int] | None:
    if ua.engine == "blink":
        match = _CHROME_MAJOR.search(ua_text)
        return ("chromium", int(match.group(1)), 0) if match else None
    if ua.engine == "gecko":
        match = _FIREFOX_MAJOR.search(ua_text)
        return ("firefox", int(match.group(1)), 0) if match else None
    if ua.engine == "webkit":
        if ua.os in {"ios", "ipados"} and ua.os_version:
            major, _, minor = ua.os_version.partition(".")
            if major.isdigit():
                return ("safari", int(major), int(minor.split(".")[0] or 0) if minor else 0)
        match = _SAFARI_VERSION.search(ua_text)
        if match:
            return ("safari", int(match.group(1)), int(match.group(2) or 0))
    return None


def _version(text: str) -> tuple[int, int]:
    major, _, minor = text.partition(".")
    return int(major), int(minor or 0)


# ── R03 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R03",
    "ua-version-vs-features",
    "Claimed browser version is 2+ versions away from its feature set",
    ("ua-spoofing",),
    "medium",
    ("env.navigator", "engine.es-features"),
)
def _r03(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    features = ctx.fact("engine.es-features", "features")
    if claimed is None or features is None or not isinstance(features.value, Mapping):
        return skip(["env.navigator/userAgent", "engine.es-features/features"])
    ua, ua_fact = claimed
    version = _engine_version(ua, ua_fact.value)
    if version is None:
        return skip(["browser version"], ua_fact)
    engine, major, _minor = version
    lowest: tuple[int, str] | None = None  # newest present feature → minimum major
    highest: tuple[int, str] | None = None  # oldest absent feature → maximum major
    for name, present in sorted(features.value.items()):
        shipped = _ref(ctx).es_features.get(name, {}).get(engine)
        if shipped is None or not isinstance(present, bool):
            continue
        ship_major, ship_minor = _version(shipped)
        if present and (lowest is None or ship_major > lowest[0]):
            lowest = (ship_major, name)
        if not present:
            bound = ship_major - (1 if ship_minor == 0 else 0)
            if highest is None or bound < highest[0]:
                highest = (bound, name)
    if lowest is None and highest is None:
        return skip(["reference features"], ua_fact, features, finding="no-reference")
    details: dict[str, Any] = {"engine": engine, "uaMajor": major}
    if highest is not None and major - highest[0] >= 2:
        details.update(maxMajor=highest[0], absentFeature=highest[1])
        return hit("ua-newer-than-features", details, ua_fact, features)
    if lowest is not None and lowest[0] - major >= 2:
        details.update(minMajor=lowest[0], presentFeature=lowest[1])
        return hit("ua-older-than-features", details, ua_fact, features)
    return ok("consistent", details, ua_fact, features)


# ── R04 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R04",
    "ua-chrome-without-pq",
    "Chrome 131+ without the X25519MLKEM768 key exchange",
    ("spoofing",),
    "low",
    ("env.navigator", "net.tls.clienthello"),
)
def _r04(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    groups = ctx.fact("net.tls.clienthello", "supportedGroups")
    if claimed is None or groups is None or not isinstance(groups.value, list):
        return skip(["env.navigator/userAgent", "net.tls.clienthello/supportedGroups"])
    ua, ua_fact = claimed
    match = _CHROME_MAJOR.search(ua_fact.value)
    if not ua.chromium or match is None or int(match.group(1)) < 131:
        return ok("not-applicable", {"uaBrowser": ua.browser}, ua_fact)
    if X25519_MLKEM768 in groups.value:
        return ok("pq-offered", {"uaVersion": int(match.group(1))}, ua_fact, groups)
    # Enterprise policy PostQuantumKeyAgreementEnabled=false also produces this; hence "low".
    return hit("pq-key-share-missing", {"uaVersion": int(match.group(1))}, ua_fact, groups)


_PSEUDO_ORDERS: Final = {
    "blink": frozenset({"masp"}),
    "gecko": frozenset({"mpas"}),
    "webkit": frozenset({"mspa", "msap"}),
}


def _pseudo_order(ctx: RuleContext) -> tuple[str, Fact] | None:
    raw = ctx.fact("net.http2.frames", "pseudoHeaderOrder")
    if raw is not None and isinstance(raw.value, list):
        letters = "".join(
            name[1] for name in raw.value if isinstance(name, str) and name.startswith(":")
        )
        return letters, raw
    akamai = ctx.network("akamaiH2")
    if akamai is not None and isinstance(akamai.value, str) and akamai.value.count("|") == 3:
        return akamai.value.rsplit("|", 1)[1].replace(",", ""), akamai
    return None


# ── R05 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R05",
    "h2-order-vs-engine",
    "HTTP/2 pseudo-header order does not match the browser engine",
    ("spoofing",),
    "medium",
    ("env.navigator", "net.http2.frames"),
)
def _r05(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    order = _pseudo_order(ctx)
    if claimed is None or order is None:
        return skip(["env.navigator/userAgent", "net.http2.frames/pseudoHeaderOrder"])
    ua, ua_fact = claimed
    expected = _PSEUDO_ORDERS.get(ua.engine or "")
    if expected is None:
        return skip(["engine"], ua_fact, finding="no-reference")
    letters, fact = order
    details = {"engine": ua.engine, "expected": sorted(expected), "observed": letters}
    if letters in expected:
        return ok("consistent", details, ua_fact, fact)
    return hit("h2-pseudo-header-order", details, ua_fact, fact)


def _initial_ttl(ttl: float) -> int:
    return 64 if ttl <= 64 else 128 if ttl <= 128 else 255


# ── R06 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R06",
    "tcp-ttl-os-vs-ua",
    "OS implied by the TCP initial TTL differs from the user agent",
    ("proxy", "vm", "spoofing"),
    "medium",
    ("env.navigator", "net.tcp.syn"),
)
def _r06(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    ttl_fact = ctx.fact("net.tcp.syn", "ttl")
    ttl = _number(ttl_fact)
    if claimed is None or claimed[0].os is None or ttl is None or ttl <= 0:
        return skip(["env.navigator/userAgent", "net.tcp.syn/ttl"])
    ua, ua_fact = claimed
    initial = _initial_ttl(ttl)
    expected = 128 if ua.os == "windows" else 64
    tcp_os = {64: "unix", 128: "windows"}.get(initial, "other")
    details = {"initialTtl": initial, "tcpOs": tcp_os, "ttl": int(ttl), "uaOs": ua.os}
    if initial == expected:
        return ok("consistent", details, ua_fact, ttl_fact)
    return hit("tcp-ttl-mismatch", details, ua_fact, ttl_fact)


# ── R07 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R07",
    "small-mss-datacenter",
    "Reduced TCP MSS from a hosting network",
    ("vpn", "tunnel"),
    "medium",
    ("net.tcp.syn", "net.ip.intel"),
)
def _r07(ctx: RuleContext) -> Outcome:
    mss_fact = ctx.fact("net.tcp.syn", "mss")
    asn_type = ctx.fact("net.ip.intel", "asnType")
    mss = _number(mss_fact)
    if mss is None or _text(asn_type) is None:
        return skip(["net.tcp.syn/mss", "net.ip.intel/asnType"])
    details: dict[str, Any] = {"asnType": asn_type.value, "mss": int(mss)}
    org = ctx.fact("net.ip.intel", "asOrg")
    if _text(org) is not None:
        details["asOrg"] = org.value
    if mss < 1400 and asn_type.value == "hosting":
        return hit("tunnel-from-hosting", details, mss_fact, asn_type, org)
    return ok("consistent", details, mss_fact, asn_type)


def _canonical_zone(ctx: RuleContext, zone: str) -> str:
    return _ref(ctx).timezone_aliases.get(zone, zone)


# ── R08 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R08",
    "timezone-vs-geoip",
    "Browser time zone differs from the IP's time zone",
    ("vpn", "proxy"),
    "low",
    ("env.intl", "net.ip.intel"),
)
def _r08(ctx: RuleContext) -> Outcome:
    browser = ctx.fact("env.intl", "timeZone")
    geo = ctx.fact("net.ip.intel", "timeZone")
    if _text(browser) is None or _text(geo) is None:
        return skip(["env.intl/timeZone", "net.ip.intel/timeZone"])
    left, right = _canonical_zone(ctx, browser.value), _canonical_zone(ctx, geo.value)
    details: dict[str, Any] = {"ipTimeZone": right, "timeZone": left}
    country = ctx.fact("net.ip.intel", "country")
    if _text(country) is not None:
        details["ipCountry"] = country.value.upper()
    if left == right:
        return ok("consistent", details, browser, geo)
    return hit("timezone-mismatch", details, browser, geo, country)


def _primary_language(tags: Iterable[str]) -> str | None:
    for tag in tags:
        base = tag.strip().split("-")[0].lower()
        if base and base != "*":
            return base
    return None


def _accept_language(header: str) -> list[str]:
    weighted: list[tuple[float, int, str]] = []
    for index, part in enumerate(header.split(",")):
        tag, _, params = part.strip().partition(";")
        quality = 1.0
        for param in params.split(";"):
            key, _, value = param.strip().partition("=")
            if key == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        if tag:
            weighted.append((-quality, index, tag))
    return [tag for _, _, tag in sorted(weighted)]


# ── R09 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R09",
    "accept-language-vs-languages",
    "Accept-Language and navigator.languages disagree on the primary language",
    ("spoofing",),
    "medium",
    ("net.http.headers", "env.navigator"),
)
def _r09(ctx: RuleContext) -> Outcome:
    header = ctx.header("accept-language")
    languages = ctx.fact("env.navigator", "languages")
    if (
        _text(header) is None
        or languages is None
        or not isinstance(languages.value, list)
        or not languages.value
    ):
        return skip(["net.http.headers/accept-language", "env.navigator/languages"])
    http = _primary_language(_accept_language(header.value))
    js = _primary_language(tag for tag in languages.value if isinstance(tag, str))
    if http is None or js is None:
        return skip(["primary language"], header, languages)
    details = {"httpPrimary": http, "jsPrimary": js}
    if http == js:
        return ok("consistent", details, header, languages)
    return hit("language-mismatch", details, header, languages)


def _ip(text: Any) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    if not isinstance(text, str):
        return None
    try:
        return ipaddress.ip_address(text.strip("[]"))
    except ValueError:
        return None


# ── R10 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R10",
    "webrtc-ip-vs-http-ip",
    "WebRTC server-reflexive address differs from the HTTP client address",
    ("proxy",),
    "medium",
    ("media.ice", "net.ip.intel"),
)
def _r10(ctx: RuleContext) -> Outcome:
    http_fact = ctx.fact("net.ip.intel", "ip")
    candidates = ctx.fact("media.ice", "candidates")
    http_ip = _ip(_text(http_fact))
    if http_ip is None or candidates is None or not isinstance(candidates.value, list):
        return skip(["net.ip.intel/ip", "media.ice/candidates"])
    srflx = sorted(
        {
            str(address)
            for item in candidates.value
            if isinstance(item, Mapping) and item.get("type") == "srflx"
            if (address := _ip(item.get("address"))) is not None
            and address.version == http_ip.version
        }
    )
    if not srflx:
        return skip(["srflx candidate of the same IP version"], http_fact, candidates)
    details = {"httpIp": str(http_ip), "srflx": srflx}
    if str(http_ip) in srflx:
        return ok("consistent", details, http_fact, candidates)
    return hit("srflx-differs", details, http_fact, candidates)


# ── R11 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R11",
    "dns-country-vs-ip",
    "DNS resolver country differs from the IP country",
    ("vpn",),
    "low",
    ("net.dns.resolver", "net.ip.intel"),
)
def _r11(ctx: RuleContext) -> Outcome:
    resolver = ctx.fact("net.dns.resolver", "resolverCountry")
    country = ctx.fact("net.ip.intel", "country")
    if _text(resolver) is None or _text(country) is None:
        return skip(["net.dns.resolver/resolverCountry", "net.ip.intel/country"])
    details = {"ipCountry": country.value.upper(), "resolverCountry": resolver.value.upper()}
    if details["ipCountry"] == details["resolverCountry"]:
        return ok("consistent", details, resolver, country)
    return hit("dns-country-mismatch", details, resolver, country)


_CONTEXT_FIELDS: Final = (
    ("env.navigator", "userAgent"),
    ("env.navigator", "languages"),
    ("env.hardware", "hardwareConcurrency"),
    ("env.intl", "timeZone"),
)


# ── R12 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R12",
    "cross-context",
    "Main thread and workers report different values",
    ("anti-detect",),
    "high",
    ("env.navigator", "env.hardware", "env.intl", "engine.context-consistency"),
)
def _r12(ctx: RuleContext) -> Outcome:
    observed: dict[str, dict[str, Fact]] = {}
    for signal_id, name in _CONTEXT_FIELDS:
        for context in ctx.records(signal_id):
            fact = ctx.fact(signal_id, name, ctx=context)
            if fact is not None:
                observed.setdefault(name, {})[context] = fact
    contexts = ctx.fact("engine.context-consistency", "contexts")
    if contexts is not None and isinstance(contexts.value, Mapping):
        for context, values in sorted(contexts.value.items()):
            if not isinstance(values, Mapping):
                continue
            for _, name in _CONTEXT_FIELDS:
                fact = ctx.fact("engine.context-consistency", "contexts", context, name)
                if fact is not None:
                    observed.setdefault(name, {}).setdefault(f"probe:{context}", fact)
    compared = {name: facts for name, facts in observed.items() if len(facts) >= 2}
    if not compared:
        return skip(["values from two execution contexts"])
    for name, facts in sorted(compared.items()):
        values = {canonical_bytes(fact.value) for fact in facts.values()}
        if len(values) > 1:
            return hit(
                "context-mismatch",
                {"contexts": sorted(facts), "field": name},
                *[facts[key] for key in sorted(facts)],
            )
    citations = [facts[key] for _, facts in sorted(compared.items()) for key in sorted(facts)]
    return ok("consistent", {"fields": sorted(compared)}, *citations)


def _webgl_gpu(ctx: RuleContext) -> tuple[Fact | None, Fact | None, str | None]:
    renderer = ctx.fact("render.webgl-params", "unmaskedRenderer") or ctx.fact(
        "render.webgl-params", "renderer"
    )
    vendor = ctx.fact("render.webgl-params", "unmaskedVendor") or ctx.fact(
        "render.webgl-params", "vendor"
    )
    return renderer, vendor, gpu_vendor(_text(renderer), _text(vendor))


# ── R13 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R13",
    "webgl-renderer-vs-ua",
    "WebGL renderer is impossible for the claimed OS, or software or virtual",
    ("spoofing", "headless", "vm"),
    "high",
    ("render.webgl-params", "env.navigator"),
)
def _r13(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    renderer, vendor_fact, vendor = _webgl_gpu(ctx)
    if claimed is None or claimed[0].os is None or renderer is None:
        return skip(["env.navigator/userAgent", "render.webgl-params/unmaskedRenderer"])
    ua, ua_fact = claimed
    backend = gpu_backend(_text(renderer))
    details: dict[str, Any] = {
        "backend": backend,
        "gpuVendor": vendor,
        "renderer": renderer.value,
        "uaOs": ua.os,
    }
    if vendor == "apple" and ua.os not in _APPLE_OS:
        return hit("apple-gpu-off-apple", details, ua_fact, renderer, vendor_fact)
    if backend == "d3d" and ua.os != "windows":
        return hit("direct3d-off-windows", details, ua_fact, renderer)
    if backend == "metal" and ua.os not in _APPLE_OS:
        return hit("metal-off-apple", details, ua_fact, renderer)
    if vendor in {"vmware", "virtualbox", "parallels"}:
        return hit("virtual-gpu", details, ua_fact, renderer, vendor_fact)
    if vendor == "software" and not ua.headless:
        return hit("software-renderer", details, ua_fact, renderer, vendor_fact)
    return ok("consistent", details, ua_fact, renderer, vendor_fact)


# ── R14 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R14",
    "webgpu-vs-webgl-vendor",
    "WebGPU adapter vendor differs from the WebGL vendor",
    ("spoofing",),
    "medium",
    ("render.webgpu", "render.webgl-params"),
)
def _r14(ctx: RuleContext) -> Outcome:
    renderer, vendor_fact, webgl = _webgl_gpu(ctx)
    adapters = ctx.fact("render.webgpu", "adapters")
    if webgl is None or adapters is None or not isinstance(adapters.value, list):
        return skip(["render.webgl-params/unmaskedVendor", "render.webgpu/adapters"])
    found: set[str] = set()
    for adapter in adapters.value:
        if not isinstance(adapter, Mapping):
            continue
        texts = [adapter.get(key) for key in ("description", "vendor", "architecture")]
        vendor = gpu_vendor(*(text if isinstance(text, str) else None for text in texts))
        if vendor is not None:
            found.add(vendor)
    webgpu = sorted(found)
    if not webgpu:
        return skip(["WebGPU adapter vendor"], adapters)
    details = {"webglVendor": webgl, "webgpuVendors": webgpu}
    if webgl in webgpu:
        return ok("consistent", details, renderer, vendor_fact, adapters)
    return hit("gpu-vendor-mismatch", details, renderer, vendor_fact, adapters)


def _string_set(fact: Fact | None) -> set[str] | None:
    if fact is None or not isinstance(fact.value, list):
        return None
    return {item for item in fact.value if isinstance(item, str)}


# ── R15 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R15",
    "fonts-vs-os",
    "Installed fonts belong to another OS",
    ("spoofing",),
    "medium",
    ("render.fonts", "env.navigator"),
)
def _r15(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    probed_fact = ctx.fact("render.fonts", "probed")
    detected_fact = ctx.fact("render.fonts", "detected")
    probed, detected = _string_set(probed_fact), _string_set(detected_fact)
    if claimed is None or claimed[0].os is None or probed is None or detected is None:
        return skip(["env.navigator/userAgent", "render.fonts/probed", "render.fonts/detected"])
    ua, ua_fact = claimed
    core = _ref(ctx).core_fonts.get(ua.os)
    if core is None or core not in probed:
        return skip([f"core font of {ua.os}"], ua_fact, probed_fact, finding="no-reference")
    own = "apple" if ua.os in _APPLE_OS else ua.os
    foreign = sorted(
        font
        for family, fonts in _ref(ctx).exclusive_fonts.items()
        if family != own
        for font in fonts
        if font in detected
    )
    missing = [] if core in detected else [core]
    details = {"missing": missing, "uaOs": ua.os, "unexpected": foreign}
    if missing and foreign:
        return hit("foreign-fonts", details, ua_fact, probed_fact, detected_fact)
    return ok("consistent", details, ua_fact, detected_fact)


def _math_architecture(ctx: RuleContext) -> tuple[str, Fact] | None:
    for name in ("nanSignByte", "architecture"):
        fact = ctx.fact("engine.math", name)
        value = _number(fact)
        if value == 255:
            return "x86", fact
        if value == 127:
            return "arm", fact
    return None


# ── R16 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R16",
    "cpu-arch-vs-uach",
    "CPU architecture measured by audio or Math differs from UA-CH architecture",
    ("spoofing",),
    "high",
    ("env.uach", "engine.math", "audio.offline.compressor"),
)
def _r16(ctx: RuleContext) -> Outcome:
    claimed = ctx.fact("env.uach", "architecture")
    measured = _math_architecture(ctx)
    claimed_text = (_text(claimed) or "").lower()
    if claimed_text not in {"x86", "arm"} or measured is None:
        return skip(["env.uach/architecture", "engine.math/nanSignByte"])
    arch, fact = measured
    details = {"claimed": claimed_text, "measured": arch}
    if arch == claimed_text:
        return ok("consistent", details, claimed, fact)
    return hit("cpu-arch-mismatch", details, claimed, fact)


# ── R17 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R17",
    "math-vs-engine",
    "Math results belong to another JavaScript engine",
    ("spoofing",),
    "medium",
    ("engine.math", "env.navigator"),
)
def _r17(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    results = ctx.fact("engine.math", "results")
    if claimed is None or claimed[0].engine is None or results is None:
        return skip(["env.navigator/userAgent", "engine.math/results"])
    ua, ua_fact = claimed
    signature = sha256_hex(canonical_bytes(results.value))
    engines = _ref(ctx).math_signatures.get(signature)
    if engines is None:
        return skip(["math signature"], ua_fact, results, finding="no-reference")
    details = {"signatureEngines": sorted(engines), "uaEngine": ua.engine}
    if ua.engine in engines:
        return ok("consistent", details, ua_fact, results)
    return hit("math-engine-mismatch", details, ua_fact, results)


def _runs_differ(ctx: RuleContext, signal_id: str) -> tuple[bool, Fact | None] | None:
    record = ctx.record(signal_id)
    if record is None or not record.ok:
        return None
    if record.stable_across_runs is False or len({canonical_bytes(r) for r in record.raw_runs}) > 1:
        if record.raw_runs:
            runs = list(record.raw_runs)
            return True, Fact(runs, Citation(signal_id, record.ctx, "/rawRuns", runs))
        flag = record.stable_across_runs
        return True, Fact(flag, Citation(signal_id, record.ctx, "/stableAcrossRuns", flag))
    if record.runs > 1 and record.stable_across_runs is True:
        return False, None
    return None


def _run_count(ctx: RuleContext) -> int | None:
    for signal_id in ("render.canvas2d", "audio.offline.compressor"):
        record = ctx.record(signal_id)
        if record is not None and record.ok:
            return record.runs
    return None


# ── R18 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R18",
    "render-noise",
    "Canvas or audio output carries injected noise",
    ("privacy-protection", "anti-detect"),
    "info",
    ("render.canvas2d", "audio.offline.compressor"),
)
def _r18(ctx: RuleContext) -> Outcome:
    canvas_runs = _runs_differ(ctx, "render.canvas2d")
    audio_runs = _runs_differ(ctx, "audio.offline.compressor")
    deviation = ctx.fact("render.canvas2d", "knownAnswerDeviation")
    cross_site = ctx.fact("render.canvas2d", "crossSiteDiffers")
    found: list[str] = []
    facts: list[Fact | None] = []
    if canvas_runs is not None and canvas_runs[0]:
        found.append("canvas-runs-differ")
        facts.append(canvas_runs[1])
    if (_number(deviation) or 0) > 0:
        found.append("canvas-known-answer-deviation")
        facts.append(deviation)
    if cross_site is not None and cross_site.value is True:
        found.append("canvas-cross-site-differs")
        facts.append(cross_site)
    if audio_runs is not None and audio_runs[0]:
        found.append("audio-runs-differ")
        facts.append(audio_runs[1])
    if found:
        if "canvas-runs-differ" in found or "audio-runs-differ" in found:
            scope = "per-call"
        elif "canvas-cross-site-differs" in found:
            scope = "per-site"
        else:
            scope = "unknown"
        return hit(
            "noise-detected",
            {"indicators": found, "runs": _run_count(ctx), "scope": scope},
            *facts,
        )
    if canvas_runs is None and audio_runs is None and deviation is None:
        return skip(["render.canvas2d (2 runs)", "audio.offline.compressor (2 runs)"])
    return ok("no-noise", {}, deviation, cross_site)


# ── R19 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R19",
    "screen-geometry",
    "Window or available area larger than the screen",
    ("spoofing",),
    "medium",
    ("env.screen",),
)
def _r19(ctx: RuleContext) -> Outcome:
    facts = {
        name: ctx.fact("env.screen", name)
        for name in ("width", "height", "availWidth", "availHeight", "outerWidth", "outerHeight")
    }
    values = {name: _number(fact) for name, fact in facts.items()}
    if values["width"] is None or values["height"] is None:
        return skip(["env.screen/width", "env.screen/height"])
    extended = ctx.fact("env.screen", "isExtended")
    problems: list[str] = []
    cited: list[Fact | None] = [facts["width"], facts["height"]]
    for avail, total in (("availWidth", "width"), ("availHeight", "height")):
        if values[avail] is not None and values[avail] > values[total]:
            problems.append(f"{avail}>{total}")
            cited.append(facts[avail])
    multi_screen = extended is not None and extended.value is True
    for outer, total in (("outerWidth", "width"), ("outerHeight", "height")):
        # Maximized windows overhang the screen by their invisible borders (up to 16 px).
        if not multi_screen and values[outer] is not None and values[outer] > values[total] + 32:
            problems.append(f"{outer}>{total}")
            cited.append(facts[outer])
    if problems:
        return hit("screen-geometry-impossible", {"problems": problems}, *cited, extended)
    return ok("consistent", {}, *cited)


# ── R20 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R20",
    "screen-vs-device-model",
    "Screen size or pixel ratio impossible for the device model",
    ("spoofing",),
    "medium",
    ("env.navigator", "env.uach", "env.screen"),
)
def _r20(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    width, height = ctx.fact("env.screen", "width"), ctx.fact("env.screen", "height")
    ratio = ctx.fact("env.screen", "devicePixelRatio")
    if (
        claimed is None
        or _number(width) is None
        or _number(height) is None
        or _number(ratio) is None
    ):
        return skip(["env.navigator/userAgent", "env.screen/width", "env.screen/devicePixelRatio"])
    _, ua_fact = claimed
    size = tuple(sorted((int(width.value), int(height.value))))
    dpr = float(ratio.value)
    if "iPhone" in ua_fact.value:
        allowed_sizes = _ref(ctx).iphone_screens
        allowed_ratios = _ref(ctx).iphone_pixel_ratios
        model = "iPhone"
        model_fact: Fact | None = None
    else:
        model_fact = ctx.fact("env.uach", "model")
        entries = _ref(ctx).android_models.get(_text(model_fact) or "")
        if not entries:
            return skip(["device model reference"], ua_fact, model_fact, finding="no-reference")
        allowed_sizes = frozenset((w, h) for w, h, _ in entries)
        allowed_ratios = frozenset(r for _, _, r in entries)
        model = model_fact.value
    details = {"model": model, "pixelRatio": dpr, "screen": list(size)}
    if size in allowed_sizes and dpr in allowed_ratios:
        return ok("consistent", details, ua_fact, model_fact, width, height, ratio)
    return hit("device-geometry-impossible", details, ua_fact, model_fact, width, height, ratio)


# ── R21 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R21",
    "voices-vs-os",
    "Local speech voices belong to another OS",
    ("spoofing",),
    "medium",
    ("audio.speech-voices", "env.navigator"),
)
def _r21(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    voices = ctx.fact("audio.speech-voices", "voices")
    if (
        claimed is None
        or claimed[0].os is None
        or voices is None
        or not isinstance(voices.value, list)
    ):
        return skip(["env.navigator/userAgent", "audio.speech-voices/voices"])
    ua, ua_fact = claimed
    local = [v for v in voices.value if isinstance(v, Mapping) and v.get("localService") is True]
    apple = sorted(
        str(v.get("name")) for v in local if str(v.get("voiceURI", "")).startswith("com.apple.")
    )
    microsoft = sorted(
        str(v.get("name")) for v in local if str(v.get("name", "")).startswith("Microsoft ")
    )
    details: dict[str, Any] = {"uaOs": ua.os, "localVoices": len(local)}
    if apple and ua.os not in _APPLE_OS:
        return hit("apple-voices", {"uaOs": ua.os, "voices": apple[:5]}, ua_fact, voices)
    if microsoft and ua.os != "windows":
        return hit("windows-voices", {"uaOs": ua.os, "voices": microsoft[:5]}, ua_fact, voices)
    return ok("consistent", details, ua_fact, voices)


# ── R22 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R22",
    "codecs-vs-os",
    "Codec support impossible for the claimed OS",
    ("spoofing",),
    "low",
    ("media.video-codecs", "audio.codecs", "env.navigator"),
)
def _r22(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    tables = [
        fact
        for fact in (ctx.fact("media.video-codecs", "support"), ctx.fact("audio.codecs", "support"))
        if fact is not None and isinstance(fact.value, Mapping)
    ]
    if claimed is None or claimed[0].os is None or not tables:
        return skip(["env.navigator/userAgent", "media.video-codecs/support"])
    ua, ua_fact = claimed
    checked: list[str] = []
    impossible: list[str] = []
    for fact in tables:
        for mime, result in sorted(fact.value.items()):
            allowed = _ref(ctx).codec_os.get(mime)
            if allowed is None:
                continue
            checked.append(mime)
            if result in ("probably", "maybe", True) and ua.os not in allowed:
                impossible.append(mime)
    if not checked:
        return skip(["codec reference"], ua_fact, *tables, finding="no-reference")
    details = {"checked": sorted(checked), "uaOs": ua.os}
    if impossible:
        return hit(
            "codec-impossible", {**details, "impossible": sorted(impossible)}, ua_fact, *tables
        )
    return ok("consistent", details, ua_fact, *tables)


# ── R23 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R23",
    "automation-traces",
    "navigator.webdriver, automation bindings or tampered getters",
    ("automation",),
    "high",
    ("env.navigator", "ext.automation", "engine.lie-detection"),
)
def _r23(ctx: RuleContext) -> Outcome:
    webdriver = ctx.fact("env.navigator", "webdriver")
    indicators = ctx.fact("ext.automation", "indicators")
    tampered = ctx.fact("engine.lie-detection", "tampered")
    claimed = ctx.claimed_ua()
    if webdriver is None and indicators is None and tampered is None and claimed is None:
        return skip(["env.navigator/webdriver", "ext.automation/indicators"])
    found: list[str] = []
    facts: list[Fact | None] = []
    params: dict[str, Any] = {}
    if webdriver is not None and webdriver.value is True:
        found.append("webdriver")
        facts.append(webdriver)
    if claimed is not None and _HEADLESS_TOKEN in claimed[1].value:
        found.append("headless-user-agent")
        params["token"] = _HEADLESS_TOKEN
        facts.append(claimed[1])
    if indicators is not None and isinstance(indicators.value, Mapping):
        active = sorted(name for name, value in indicators.value.items() if value is True)
        if active:
            found.extend(active)
            facts.append(indicators)
    if tampered is not None and isinstance(tampered.value, list) and tampered.value:
        found.append("tampered-getters")
        facts.append(tampered)
    if found:
        return hit("automation-detected", {**params, "indicators": found}, *facts)
    return ok("no-traces", {}, webdriver, indicators, tampered)


# ── R24 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R24",
    "bot-behavior",
    "Untrusted events, clicks without movement or perfectly straight movement",
    ("bot",),
    "medium",
    ("behavior.page-activity", "behavior.pointer-dynamics"),
)
def _r24(ctx: RuleContext) -> Outcome:
    untrusted = ctx.fact("behavior.page-activity", "untrustedEvents")
    pointer_type = ctx.fact("behavior.pointer-dynamics", "pointerType")
    clicks = ctx.fact("behavior.pointer-dynamics", "clicks")
    blind = ctx.fact("behavior.pointer-dynamics", "clicksWithoutMove")
    segments = ctx.fact("behavior.pointer-dynamics", "moveSegments")
    straight = ctx.fact("behavior.pointer-dynamics", "straightSegments")
    if untrusted is None and clicks is None and segments is None:
        return skip(["behavior.page-activity/untrustedEvents", "behavior.pointer-dynamics"])
    found: list[str] = []
    facts: list[Fact | None] = []
    if (_number(untrusted) or 0) > 0:
        found.append("untrusted-events")
        facts.append(untrusted)
    n_clicks, n_blind = _number(clicks) or 0, _number(blind) or 0
    if _text(pointer_type) == "mouse" and n_clicks >= 2 and n_blind == n_clicks:
        found.append("clicks-without-movement")
        facts.extend([pointer_type, clicks, blind])
    n_segments, n_straight = _number(segments) or 0, _number(straight) or 0
    if n_segments >= 20 and n_straight == n_segments:
        found.append("straight-movement")
        facts.extend([segments, straight])
    if found:
        return hit("bot-behavior", {"indicators": found}, *facts)
    return ok("human-like", {}, untrusted, clicks, segments)


def _range(fact: Fact | None) -> tuple[float, float] | None:
    if fact is None or not isinstance(fact.value, list) or len(fact.value) != 2:
        return None
    low, high = fact.value
    if any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in (low, high)):
        return None
    return float(low), float(high)


# ── R25 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R25",
    "css-vs-js",
    "CSS-only probes disagree with values reported by JavaScript",
    ("js-spoofing",),
    "high",
    ("css.nojs-probes", "env.screen", "css.media-queries"),
)
def _r25(ctx: RuleContext) -> Outcome:
    pairs = (
        ("deviceWidth", ctx.fact("env.screen", "width")),
        ("deviceHeight", ctx.fact("env.screen", "height")),
        ("resolutionDppx", ctx.fact("env.screen", "devicePixelRatio")),
    )
    compared: list[str] = []
    mismatched: list[str] = []
    facts: list[Fact | None] = []
    for name, js in pairs:
        probe = ctx.fact("css.nojs-probes", "decoded", name)
        bounds, value = _range(probe), _number(js)
        if bounds is None or value is None:
            continue
        compared.append(name)
        facts.extend([probe, js])
        if not bounds[0] <= value <= bounds[1]:
            mismatched.append(name)
    css_scheme = ctx.fact("css.nojs-probes", "decoded", "prefersColorScheme")
    js_scheme = ctx.fact("css.media-queries", "prefersColorScheme")
    if _text(css_scheme) is not None and _text(js_scheme) is not None:
        compared.append("prefersColorScheme")
        facts.extend([css_scheme, js_scheme])
        if css_scheme.value != js_scheme.value:
            mismatched.append("prefersColorScheme")
    if not compared:
        return skip(["css.nojs-probes/decoded", "env.screen"])
    if mismatched:
        return hit("css-js-mismatch", {"compared": compared, "mismatched": mismatched}, *facts)
    return ok("consistent", {"compared": compared}, *facts)
