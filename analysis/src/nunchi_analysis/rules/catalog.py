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
from nunchi_analysis.normalize import (
    GPU_VENDOR_V2,
    UA_PARSE_CHARS,
    UA_PARSE_V2,
    UserAgent,
    font_probe,
    gpu_backend,
    gpu_vendor,
    is_grease,
    parse_user_agent,
    webgl_identity,
)
from nunchi_analysis.rules.engine import Citation, Fact, Outcome, Rule, RuleContext, hit, ok, skip
from nunchi_analysis.rules.reference import Reference
from nunchi_analysis.rules.resolver import resolver_of

__all__ = ["RULES_V1"]

RULES_V1: list[Rule] = []

_APPLE_OS: Final = frozenset({"macos", "ios", "ipados"})
# Version numbers are one to six ASCII digits: int() refuses digit runs beyond 4300
# characters, and \d would also match other scripts' digits. What another script's letters and
# digits are depends on the Unicode version of the Python that runs the rules, so \b is ASCII too.
_CHROME_MAJOR: Final = re.compile(r"\b(?:Chrome|HeadlessChrome)/([0-9]{1,6})(?![0-9])", re.ASCII)
_SAFARI_VERSION: Final = re.compile(r"\bVersion/([0-9]{1,6})(?:\.([0-9]{1,6}))?(?![0-9])", re.ASCII)
_FIREFOX_MAJOR: Final = re.compile(r"\bFirefox/([0-9]{1,6})(?![0-9])", re.ASCII)
_SHORT_NUMBER: Final = re.compile("[0-9]{1,6}")
_QVALUE: Final = re.compile(r"0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?")
"""A ``qvalue`` (RFC 9110, section 12.4.2). ``float`` takes ``nan`` too, which has no order."""
X25519_MLKEM768: Final = 0x11EC
_HEADLESS_TOKEN: Final = "HeadlessChrome"
# Node.js globals that W1's marker list names. A page's own polyfills define them too (such as
# web3 sites' ``window.Buffer``), so they say nothing about the browser.
_POLYFILL_GLOBALS: Final = frozenset({"Buffer", "emit", "spawn"})
_WEBDRIVER_GETTER: Final = "Navigator.prototype.webdriver"
# R25: the media probes of CSS probe catalog nunchi-css version 1 (W4,
# packages/css-probes/src/catalog-v1.ts), probe id -> (feature, value), restricted to the
# features the JavaScript collector (W1, css.media-queries params.queries) also queries. Pinned:
# R25 never parses a client-supplied string.
CSS_CATALOG: Final = ("nunchi-css", 1)
_CSS_BACKGROUND_BIT: Final = 0  # control.background, the control of every media probe
_CSS_MEDIA_PROBES: Final = {
    f"media.{feature}.{value}": (feature, value)
    for feature, values in (
        ("prefers-color-scheme", ("light", "dark")),
        ("prefers-reduced-motion", ("reduce",)),
        ("prefers-contrast", ("more", "less", "custom")),
        ("forced-colors", ("active",)),
        ("inverted-colors", ("inverted",)),
        ("prefers-reduced-transparency", ("reduce",)),
        ("prefers-reduced-data", ("reduce",)),
        ("color-gamut", ("srgb", "p3", "rec2020")),
        ("dynamic-range", ("high",)),
        ("pointer", ("none", "coarse", "fine")),
        ("hover", ("hover", "none")),
        ("update", ("none", "slow", "fast")),
        ("scripting", ("none", "initial-only", "enabled")),
        ("display-mode", ("browser", "minimal-ui", "standalone", "fullscreen")),
    )
    for value in values
} | {
    "media.display-mode.picture-in-picture": ("display-mode", "picture-in-picture"),
    "media.dynamic-range.video-high": ("video-dynamic-range", "high"),
    "media.pointer.any-coarse": ("any-pointer", "coarse"),
    "media.pointer.any-fine": ("any-pointer", "fine"),
    "media.hover.any-hover": ("any-hover", "hover"),
    "media.output.overflow-block-scroll": ("overflow-block", "scroll"),
    "media.output.overflow-block-paged": ("overflow-block", "paged"),
    "media.output.overflow-block-none": ("overflow-block", "none"),
}
# The `(feature: value)` queries of css.media-queries params.queries (W1) for those features.
_JS_MEDIA_VALUES: Final = {
    "prefers-color-scheme": ("light", "dark"),
    "prefers-reduced-motion": ("reduce", "no-preference"),
    "prefers-contrast": ("no-preference", "high", "more", "low", "less", "forced", "custom"),
    "forced-colors": ("active", "none"),
    "inverted-colors": ("inverted", "none"),
    "prefers-reduced-transparency": ("reduce", "no-preference"),
    "prefers-reduced-data": ("no-preference", "reduce"),
    "color-gamut": ("rec2020", "p3", "srgb"),
    "dynamic-range": ("high", "standard"),
    "video-dynamic-range": ("standard", "high"),
    "pointer": ("none", "coarse", "fine"),
    "any-pointer": ("none", "coarse", "fine"),
    "hover": ("hover", "none"),
    "any-hover": ("hover", "none"),
    "update": ("fast", "slow", "none"),
    "scripting": ("none", "initial-only", "enabled"),
    "display-mode": (
        "browser", "fullscreen", "standalone", "minimal-ui", "picture-in-picture",
        "window-controls-overlay",
    ),
    "overflow-block": ("none", "scroll", "paged"),
}  # fmt: skip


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


def _number_value(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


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


def _arm_linux(platform: Fact | None) -> bool:
    """Whether ``navigator.platform`` names an ARM Linux, as an Android browser's does even while
    its desktop site claims Linux on an x86 PC."""
    return (_text(platform) or "").startswith(("Linux arm", "Linux aarch64"))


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
        # Android's desktop site claims Linux, but a WebView an app gave a user agent of its own
        # still sends Android as its UA-CH platform.
        desktop_site = {family, ua.os} == {"android", "linux"} and _arm_linux(platform)
        if family != ua.os and not desktop_site:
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
        if ua.browser not in (None, "safari") and ua.os not in {"ios", "ipados"}:
            # An iOS browser asked for the desktop site: a Macintosh string with an iOS-only
            # product token. Its Version/ token is frozen and the iOS version is hidden, so the
            # WebKit version is unknown.
            return None
        if ua.os in {"ios", "ipados"} and ua.os_version:
            major, _, minor = ua.os_version.partition(".")
            if _SHORT_NUMBER.fullmatch(major):
                head = minor.split(".")[0]
                return ("safari", int(major), int(head) if _SHORT_NUMBER.fullmatch(head) else 0)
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
    present = ctx.fact("engine.es-features", "present")
    record = ctx.record("engine.es-features")
    if claimed is None or present is None or not isinstance(present.value, list):
        return skip(["env.navigator/userAgent", "engine.es-features/present"])
    if record is None or record.v != 1:
        # Version 1 of the collector probes every feature of the reference table, so a feature
        # missing from `present` is absent. Other versions need their own reference.
        return skip(["engine.es-features v1"], present, finding="no-reference")
    ua, ua_fact = claimed
    version = _engine_version(ua, ua_fact.value)
    if version is None:
        return skip(["browser version"], ua_fact)
    engine, major, _minor = version
    available = {item for item in present.value if isinstance(item, str)}
    lowest: tuple[int, str] | None = None  # newest present feature -> minimum major
    highest: tuple[int, str] | None = None  # oldest absent feature -> maximum major
    for name, shipped_by in sorted(_ref(ctx).es_features.items()):
        shipped = shipped_by.get(engine)
        if shipped is None:
            continue
        ship_major, ship_minor = _version(shipped)
        if name in available:
            if lowest is None or ship_major > lowest[0]:
                lowest = (ship_major, name)
        else:
            bound = ship_major - (1 if ship_minor == 0 else 0)
            if highest is None or bound < highest[0]:
                highest = (bound, name)
    if lowest is None and highest is None:
        return skip(["reference features"], ua_fact, present, finding="no-reference")
    details: dict[str, Any] = {"engine": engine, "uaMajor": major}
    if highest is not None and major - highest[0] >= 2:
        details.update(maxMajor=highest[0], absentFeature=highest[1])
        return hit("ua-newer-than-features", details, ua_fact, present)
    if lowest is not None and lowest[0] - major >= 2:
        details.update(minMajor=lowest[0], presentFeature=lowest[1])
        return hit("ua-older-than-features", details, ua_fact, present)
    return ok("consistent", details, ua_fact, present)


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
    raw = ctx.fact("net.http2.frames", "pseudoHeaderOrder") or ctx.fact(
        "net.http2.frames", "headers", "pseudoHeaderOrder"
    )
    if raw is not None and isinstance(raw.value, list):
        # A client chooses these names (W3 records the header block as sent): a name shorter
        # than two characters has no letter, as in W3's Akamai fingerprint.
        letters = "".join(
            name[1:2]
            for name in raw.value
            if isinstance(name, str) and len(name) > 1 and name.startswith(":")
        )
        if letters:
            return letters, raw
    akamai = ctx.network("akamaiH2")
    if akamai is not None and isinstance(akamai.value, str) and akamai.value.count("|") == 3:
        # W3 builds this part from the same header block, so it is empty exactly when the record
        # has no letters (or no header block): then there is no order at all.
        letters = akamai.value.rsplit("|", 1)[1].replace(",", "")
        if letters:
            return letters, akamai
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


def _hosting(ctx: RuleContext) -> tuple[dict[str, Any], list[Fact]] | None:
    """Whether the address is on a hosting network, or ``None`` when no list says.

    W3 sets ``hosting`` from address lists (``null`` when none is configured, ``false`` when the
    address is on none) and ``asnType`` from ASN lists (``null`` when the ASN is on none, or when
    the ASN is unknown). ``sources`` names every configured list: when a ``hosting`` ASN-type
    list is among them and the ASN is known, a ``null`` ``asnType`` means the ASN was checked and
    is not on it.
    """
    hosting = ctx.fact("net.ip.intel", "hosting")
    asn_type = ctx.fact("net.ip.intel", "asnType")
    flag = hosting.value if hosting is not None and isinstance(hosting.value, bool) else None
    kind = _text(asn_type)
    checked: list[Fact] = []
    if flag is None and kind is None:
        asn, sources = ctx.fact("net.ip.intel", "asn"), ctx.fact("net.ip.intel", "sources")
        if _number(asn) is None or not _hosting_asn_list(sources):
            return None
        checked = [asn, sources]
    details: dict[str, Any] = {"hosting": flag is True or kind == "hosting"}
    if kind is not None:
        details["asnType"] = kind
    org = ctx.fact("net.ip.intel", "asOrg")
    if _text(org) is not None:
        details["asOrg"] = org.value
    cited = [fact for fact in (hosting, asn_type, org, *checked) if fact is not None]
    return details, cited


def _hosting_asn_list(sources: Fact | None) -> bool:
    """Whether W3's ``sources`` name an ASN-type list of type ``hosting``."""
    if sources is None or not isinstance(sources.value, list):
        return False
    return any(
        isinstance(item, Mapping)
        and item.get("field") == "asnType"
        and item.get("value") == "hosting"
        for item in sources.value
    )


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
    mss = _number(mss_fact)
    hosting = _hosting(ctx)
    if mss is None or hosting is None:
        return skip(["net.tcp.syn/mss", "net.ip.intel/hosting"])
    details, cited = hosting
    details = {**details, "mss": int(mss)}
    if mss < 1400 and details["hosting"]:
        return hit("tunnel-from-hosting", details, mss_fact, *cited)
    return ok("consistent", details, mss_fact, *cited)


def _canonical_zone(ctx: RuleContext, zone: str) -> str:
    return _ref(ctx).timezone_aliases.get(zone, zone)


# ── R08 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R08",
    "timezone-vs-geoip",
    "Browser time zone is not used in the IP's country",
    ("vpn", "proxy"),
    "low",
    ("env.intl", "net.ip.intel"),
)
def _r08(ctx: RuleContext) -> Outcome:
    # Openly licensed geolocation data has no IANA time zone, so the IP's country is compared
    # with the countries that use the browser's zone (IANA tzdata, links included).
    browser = ctx.fact("env.intl", "timeZone")
    country = ctx.fact("net.ip.intel", "country")
    if _text(browser) is None or _text(country) is None:
        return skip(["env.intl/timeZone", "net.ip.intel/country"])
    zones = _ref(ctx).zone_countries
    countries = zones.get(browser.value) or zones.get(_canonical_zone(ctx, browser.value))
    if not countries:
        return skip(["countries of the time zone"], browser, finding="no-reference")
    ip_country = country.value.upper()
    details: dict[str, Any] = {
        "ipCountry": ip_country,
        "timeZone": browser.value,
        "timeZoneCountries": sorted(countries),
    }
    if ip_country in countries:
        return ok("consistent", details, browser, country)
    return hit("timezone-mismatch", details, browser, country)


def _primary_language(tags: Iterable[str]) -> str | None:
    for tag in tags:
        base = tag.strip().split("-")[0]
        if base and base != "*":
            return base.lower() if base.isascii() else base
    return None


def _accept_language(header: str) -> list[str]:
    weighted: list[tuple[float, int, str]] = []
    for index, part in enumerate(header.split(",")):
        tag, _, params = part.strip().partition(";")
        quality = 1.0
        for param in params.split(";"):
            key, _, value = param.strip().partition("=")
            if key == "q":
                quality = float(value) if _QVALUE.fullmatch(value) else 0.0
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
        address = ipaddress.ip_address(text.strip("[]"))
    except ValueError:
        return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped  # what a dual-stack socket calls an IPv4 peer
    return address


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
    candidates = ctx.fact("media.ice", "candidates", ctx="window")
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
    observations = ctx.fact("net.dns.resolver", "observations")
    country = ctx.fact("net.ip.intel", "country")
    if observations is None or not isinstance(observations.value, list) or _text(country) is None:
        return skip(["net.dns.resolver/observations", "net.ip.intel/country"])
    networks = ctx.fact("net.dns.resolver", "resolverNetworks")
    found = resolver_of(
        observations.value,
        networks.value if networks is not None else None,
        dropped=ctx.dropped("dns"),
    )
    if found.status == "absent":
        return skip(["resolver query"], country)
    address = None
    if found.first is not None:
        address = ctx.fact("net.dns.resolver", "observations", found.first, "resolver")
    if found.status == "ambiguous":
        # The DNS observations are not authenticated (module rules.resolver): queries from
        # several operators, or queries that were refused or dropped, single out no resolver.
        return skip([f"one resolver ({found.reason})"], address, country, finding="ambiguous-input")
    if found.country is None:
        return skip(["net.dns.resolver/resolverNetworks country"], address, country)
    cited = [ctx.fact("net.dns.resolver", "resolverNetworks", i, "country") for i in found.intel]
    details = {"ipCountry": country.value.upper(), "resolverCountry": found.country}
    if details["ipCountry"] == details["resolverCountry"]:
        return ok("consistent", details, address, *cited, country)
    return hit("dns-country-mismatch", details, address, *cited, country)


_CONTEXT_FIELDS: Final = (
    ("env.navigator", "userAgent"),
    ("env.navigator", "languages"),
    ("env.hardware", "hardwareConcurrency"),
    ("env.intl", "timeZone"),
)
# Fields of the context snapshot (engine.context-consistency) that one browser reports alike in
# every context. WebGL is left out: OffscreenCanvas support differs between contexts.
_SNAPSHOT_FIELDS: Final = (
    "userAgent",
    "appVersion",
    "platform",
    "language",
    "languages",
    "hardwareConcurrency",
    "deviceMemory",
    "webdriver",
    "uaBrands",
    "uaPlatform",
    "uaMobile",
    "timeZone",
    "locale",
    "timezoneOffset",
)
# The fields above that follow the user agent a browser gives a context.
_AGENT_FIELDS: Final = frozenset(
    {"userAgent", "appVersion", "platform", "uaBrands", "uaPlatform", "uaMobile"}
)
# Contexts of the page. Shared and service workers are the browser's, outlive the page and, in
# Chromium, get the browser's own user agent instead of the one the tab was given.
_PAGE_CONTEXTS: Final = ("window", "iframe", "worker")
# (OS of the page's user agent, OS of the browser's own) a stock mobile browser shows: Android's
# desktop site, which claims Linux, a WebView with a user agent of its own, and an iPad or iPhone
# asked for the desktop site. No stock desktop browser gives a page another user agent than its
# own, so a difference there is the trace of an override, such as DevTools's, that does not
# reach those workers.
_STOCK_AGENTS: Final = frozenset(
    {
        ("android", "android"),
        ("linux", "android"),
        ("ios", "ios"),
        ("ipados", "ipados"),
        ("macos", "ios"),
        ("macos", "ipados"),
    }
)
_APPLE_MOBILE_PLATFORMS: Final = ("iPad", "iPhone", "iPod")
# Values privacy browsers rewrite in the page with JavaScript, which reaches neither workers nor
# a clean frame. DuckDuckGo's browsers for Android and iOS do so by default and, on Android, do
# not name themselves in the user agent, so a difference in these alone is no sign of spoofing.
_PAGE_REWRITES: Final = frozenset({"hardwareConcurrency", "deviceMemory"})
_FRAME_REWRITES: Final = frozenset(
    {"navigator.hardwareConcurrency", "navigator.deviceMemory", "screen.colorDepth"}
)


# ── R12 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R12",
    "cross-context",
    "Main thread and workers report different values",
    ("anti-detect",),
    "high",
    (
        "env.navigator",
        "env.hardware",
        "env.intl",
        "engine.context-consistency",
        "engine.lie-detection",
    ),
)
def _r12(ctx: RuleContext) -> Outcome:
    observed: dict[str, dict[str, Fact]] = {}  # field -> context -> value
    for signal_id, name in _CONTEXT_FIELDS:
        for context in ctx.records(signal_id):
            fact = ctx.fact(signal_id, name, ctx=context)
            if fact is not None:
                observed.setdefault(name, {}).setdefault(context, fact)
    for context in ctx.records("engine.context-consistency"):
        for name in _SNAPSHOT_FIELDS:
            fact = ctx.fact("engine.context-consistency", name, ctx=context)
            if fact is not None:
                observed.setdefault(name, {}).setdefault(context, fact)
    agents = {
        context: parse_user_agent(fact.value, UA_PARSE_V2)
        for context, fact in observed.get("userAgent", {}).items()
        if isinstance(fact.value, str)
    }
    page = next((agents[context] for context in _PAGE_CONTEXTS if context in agents), None)
    own = {  # the browser's workers that show its own user agent, as a stock browser's do
        context
        for context, agent in agents.items()
        if context not in _PAGE_CONTEXTS
        and page is not None
        and agent.engine == page.engine
        and (page.os, agent.os) in _STOCK_AGENTS
    }
    platforms = observed.get("platform", {})
    desktop_class = (  # WebKit's desktop site: MacIntel in the page, the device in its workers
        page is not None
        and page.engine == "webkit"
        and any(_text(platforms.get(context)) == "MacIntel" for context in ("window", "iframe"))
    )
    compared: dict[str, dict[str, Fact]] = {}
    for name, facts in observed.items():
        kept = {
            context: fact
            for context, fact in facts.items()
            if not (name in _AGENT_FIELDS and context in own)
            and not (
                name == "platform"
                and desktop_class
                and context not in ("window", "iframe")
                and isinstance(fact.value, str)
                and fact.value.startswith(_APPLE_MOBILE_PLATFORMS)
            )
        }
        if len(kept) >= 2:
            compared[name] = kept
    clean_frame = ctx.fact("engine.lie-detection", "cleanFrameMismatches")
    differing = sorted(
        name
        for name, facts in compared.items()
        if len({canonical_bytes(fact.value) for fact in facts.values()}) > 1
    )
    if differing and not _PAGE_REWRITES.issuperset(differing):
        contexts = sorted({context for name in differing for context in compared[name]})
        cited = [
            compared[name][context] for name in differing for context in sorted(compared[name])
        ]
        return hit("context-mismatch", {"contexts": contexts, "fields": differing}, *cited)
    if clean_frame is not None and isinstance(clean_frame.value, list) and clean_frame.value:
        fields = sorted({item for item in clean_frame.value if isinstance(item, str)})
        if not _FRAME_REWRITES.issuperset(fields):
            return hit("clean-frame-mismatch", {"fields": fields}, clean_frame)
    if not compared and clean_frame is None:
        return skip(["values from two execution contexts", "engine.lie-detection"])
    cited = [facts[context] for _, facts in sorted(compared.items()) for context in sorted(facts)]
    return ok("consistent", {"fields": sorted(compared)}, *cited, clean_frame)


def _webgl_gpu(ctx: RuleContext) -> tuple[Fact | None, Fact | None, str | None]:
    identity = webgl_identity(ctx.evidence.raw("render.webgl-params"))
    renderer = (
        ctx.fact("render.webgl-params", *identity.renderer_path) if identity.renderer_path else None
    )
    vendor = (
        ctx.fact("render.webgl-params", *identity.vendor_path) if identity.vendor_path else None
    )
    family = gpu_vendor(identity.renderer, identity.vendor, algo=GPU_VENDOR_V2)
    return renderer, vendor, family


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
        info = adapter.get("info") if isinstance(adapter, Mapping) else None
        if not isinstance(info, Mapping):
            continue
        texts = [info.get(key) for key in ("description", "vendor", "architecture")]
        known = (text if isinstance(text, str) else None for text in texts)
        vendor = gpu_vendor(*known, algo=GPU_VENDOR_V2)
        if vendor is not None:
            found.add(vendor)
    webgpu = sorted(found)
    if not webgpu:
        return skip(["WebGPU adapter vendor"], adapters)
    details = {"webglVendor": webgl, "webgpuVendors": webgpu}
    if webgl in webgpu:
        return ok("consistent", details, renderer, vendor_fact, adapters)
    return hit("gpu-vendor-mismatch", details, renderer, vendor_fact, adapters)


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
    probe_sets = ctx.fact("render.fonts", "probeSets")
    probe = font_probe(ctx.evidence.raw("render.fonts"))
    if claimed is None or claimed[0].os is None or probe is None:
        return skip(["env.navigator/userAgent", "render.fonts/probeSets"])
    ua, ua_fact = claimed
    probed, detected = set(probe.probed), set(probe.detected)
    core = _ref(ctx).core_fonts.get(ua.os)
    if core is None or core not in probed:
        return skip([f"core font of {ua.os}"], ua_fact, probe_sets, finding="no-reference")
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
        return hit("foreign-fonts", details, ua_fact, probe_sets)
    return ok("consistent", details, ua_fact, probe_sets)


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
    # env.uach version 2 keeps the high-entropy hints in highEntropy; version 1 at the top.
    claimed = ctx.fact("env.uach", "highEntropy", "architecture") or ctx.fact(
        "env.uach", "architecture"
    )
    measured = _math_architecture(ctx)
    claimed_text = (_text(claimed) or "").lower()
    if claimed_text not in {"x86", "arm"} or measured is None:
        return skip(["env.uach/highEntropy/architecture", "engine.math/nanSignByte"])
    arch, fact = measured
    details = {"claimed": claimed_text, "measured": arch}
    if arch == claimed_text:
        return ok("consistent", details, claimed, fact)
    platform = ctx.fact("env.navigator", "platform")
    if claimed_text == "x86" and _arm_linux(platform):
        # Chrome for Android's desktop site claims x86 whatever the CPU (its feature that would
        # report the real one, kAndroidDesktopUACPUArch, is off by default), and turns itself on
        # by default on most large tablets.
        return ok("android-desktop-site", details, claimed, fact, platform)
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
    found: list[str] = []
    facts: list[Fact | None] = []
    if canvas_runs is not None and canvas_runs[0]:
        found.append("canvas-runs-differ")
        facts.append(canvas_runs[1])
    if (_number(deviation) or 0) > 0:
        found.append("canvas-known-answer-deviation")
        facts.append(deviation)
    if audio_runs is not None and audio_runs[0]:
        found.append("audio-runs-differ")
        facts.append(audio_runs[1])
    if found:
        # Runs that agree while the known answer deviates: noise seeded per site or session
        # (Firefox FPP, Brave farbling). The collector dropped its cross-site frame, which
        # shares the top-level site such noise is keyed on.
        if "canvas-runs-differ" in found or "audio-runs-differ" in found:
            scope = "per-call"
        elif "canvas-known-answer-deviation" in found and canvas_runs is not None:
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
    return ok("no-noise", {}, deviation)


# ── R19 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R19",
    "screen-geometry",
    "Window or available area larger than the screen",
    ("spoofing",),
    "medium",
    ("env.screen", "env.navigator", "env.hardware"),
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
    apple = _apple_mobile(ctx)
    if multi_screen:
        pass
    elif apple:
        # iOS and iPadOS report the screen in its natural portrait orientation while the window
        # follows the rotation, and screen.orientation exists only since iOS 16.4: compare the
        # window's long and short sides with the screen's.
        screen_long = max(values["width"], values["height"])
        screen_short = min(values["width"], values["height"])
        outer = [values[n] for n in ("outerWidth", "outerHeight") if values[n] is not None]
        sides = (
            [("outerLong>screenLong", max(outer), screen_long)]
            + ([("outerShort>screenShort", min(outer), screen_short)] if len(outer) == 2 else [])
            if outer
            else []
        )
        for problem, size, limit in sides:
            if size > limit + 32:
                problems.append(problem)
        if problems:
            cited.extend([facts["outerWidth"], facts["outerHeight"], *apple])
    else:
        for outer_name, total in (("outerWidth", "width"), ("outerHeight", "height")):
            # Maximized windows overhang the screen by their invisible borders (up to 16 px).
            size = values[outer_name]
            if size is not None and size > values[total] + 32:
                problems.append(f"{outer_name}>{total}")
                cited.append(facts[outer_name])
    if problems:
        return hit("screen-geometry-impossible", {"problems": problems}, *cited, extended)
    return ok("consistent", {}, *cited)


def _apple_mobile(ctx: RuleContext) -> list[Fact]:
    """The facts showing an iPhone or iPad (iOS or iPadOS user agent, or a Mac user agent with
    touch points, which iPadOS Safari sends when it asks for desktop sites), else ``[]``."""
    claimed = ctx.claimed_ua()
    if claimed is None:
        return []
    ua, ua_fact = claimed
    if ua.os in {"ios", "ipados"}:
        return [ua_fact]
    touch = ctx.fact("env.hardware", "maxTouchPoints")
    if ua.os == "macos" and (_number(touch) or 0) > 1:
        return [ua_fact, touch]
    return []


_SAFARI_MAJOR: Final = re.compile(r"Version/([0-9]{1,3})")
_SYSTEM_VERSION: Final = re.compile(r"([0-9]{1,3})[.]([0-9]{1,3})(?:[.]|$)")


def _ios_major(ua: UserAgent, ua_text: str) -> int | None:
    """The iOS major an iPhone's user agent reports, or ``None`` when it does not tell. Since
    iOS 26, WebKit writes 18.6 or 18.7 as the system version; only Safari's ``Version/`` token
    follows the real one, and a web view has none."""
    match = _SYSTEM_VERSION.match(ua.os_version or "")
    major, minor = (int(match.group(1)), int(match.group(2))) if match else (0, 0)
    if safari := _SAFARI_MAJOR.search(ua_text[:UA_PARSE_CHARS]):
        return max(major, int(safari.group(1)))
    return None if major == 0 or (major == 18 and minor >= 6) else major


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
    ua, ua_fact = claimed
    size = tuple(sorted((int(width.value), int(height.value))))
    dpr = float(ratio.value)
    if "iPhone" in ua_fact.value:
        allowed_sizes = _ref(ctx).iphone_screens
        allowed_ratios = _ref(ctx).iphone_pixel_ratios
        model = "iPhone"
        model_fact: Fact | None = None
    else:
        model_fact = ctx.fact("env.uach", "highEntropy", "model") or ctx.fact("env.uach", "model")
        entries = _ref(ctx).android_models.get(_text(model_fact) or "")
        if not entries:
            return skip(["device model reference"], ua_fact, model_fact, finding="no-reference")
        allowed_sizes = frozenset((w, h) for w, h, _ in entries)
        allowed_ratios = frozenset(r for _, _, r in entries)
        model = model_fact.value
    details = {"model": model, "pixelRatio": dpr, "screen": list(size)}
    if size in allowed_sizes and dpr in allowed_ratios:
        return ok("consistent", details, ua_fact, model_fact, width, height, ratio)
    if model == "iPhone":
        ios = _ios_major(ua, ua_fact.value)
        if ios is None or ios > _ref(ctx).iphone_ios:
            # A newer system may run on an iPhone newer than the table.
            return skip(
                ["device model reference"], ua_fact, width, height, ratio, finding="no-reference"
            )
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
    named = [
        (v["name"], v["voiceURI"])
        for v in local
        if isinstance(v.get("name"), str) and isinstance(v.get("voiceURI"), str)
    ]
    apple = sorted(name for name, uri in named if uri.startswith("com.apple."))
    microsoft = sorted(name for name, _ in named if name.startswith("Microsoft "))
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
        for signal_id in ("media.video-codecs", "audio.codecs")
        for name in ("canPlayType", "mediaSource")
        if (fact := ctx.fact(signal_id, name)) is not None and isinstance(fact.value, Mapping)
    ]
    if claimed is None or claimed[0].os is None or not tables:
        return skip(["env.navigator/userAgent", "media.video-codecs/canPlayType"])
    ua, ua_fact = claimed
    checked: set[str] = set()
    impossible: set[str] = set()
    for fact in tables:
        for mime, result in fact.value.items():
            allowed = _ref(ctx).codec_os.get(mime)
            if allowed is None:
                continue
            checked.add(mime)
            if result in ("probably", "maybe", True) and ua.os not in allowed:
                impossible.add(mime)
    if not checked:
        return skip(["codec reference"], ua_fact, *tables, finding="no-reference")
    details = {"checked": sorted(checked), "uaOs": ua.os}
    if impossible:
        return hit(
            "codec-impossible", {**details, "impossible": sorted(impossible)}, ua_fact, *tables
        )
    return ok("consistent", details, ua_fact, *tables)


def _replaced(members: Fact | None) -> set[str]:
    """The members of ``engine.lie-detection`` that JavaScript replaced."""
    listed = members.value if members is not None and isinstance(members.value, list) else ()
    return {
        member["member"]
        for member in listed
        if isinstance(member, Mapping)
        and isinstance(member.get("member"), str)
        and member.get("present") is not False
        and (
            member.get("native") is False
            or member.get("shadowedOnInstance") is True
            or member.get("stackNamesExtension") is True
        )
    }


# ── R23 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R23",
    "automation-traces",
    "navigator.webdriver, automation bindings or a headless user agent",
    ("automation",),
    "high",
    ("env.navigator", "ext.automation", "engine.lie-detection"),
)
def _r23(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    automation = ctx.record("ext.automation")
    lies = ctx.record("engine.lie-detection")
    has_navigator = bool(ctx.records("env.navigator")) or bool(
        ctx.records("engine.context-consistency")
    )
    if claimed is None and automation is None and lies is None and not has_navigator:
        return skip(["env.navigator/webdriver", "ext.automation", "engine.lie-detection"])
    found: list[str] = []
    params: dict[str, Any] = {}
    facts: list[Fact | None] = []

    def note(indicator: str, *cited: Fact | None) -> None:
        if indicator not in found:
            found.append(indicator)
        facts.extend(cited)

    for signal_id in ("env.navigator", "ext.automation", "engine.context-consistency"):
        for context in ctx.records(signal_id):
            webdriver = ctx.fact(signal_id, "webdriver", ctx=context)
            if webdriver is not None and webdriver.value is True:
                note("webdriver", webdriver)
    definition = ctx.fact("ext.automation", "webdriverDefinition")
    if definition is not None and definition.value == "own":
        note("webdriver-redefined", definition)
    # Unlike the getters of I03, privacy tools have no reason to replace this one.
    members = ctx.fact("engine.lie-detection", "members")
    if _WEBDRIVER_GETTER in {name.removeprefix("get:") for name in _replaced(members)}:
        note("webdriver-redefined", members)
    agents = [claimed[1]] if claimed is not None else []
    for signal_id, name in (
        ("env.navigator", "userAgent"),
        ("engine.context-consistency", "userAgent"),
        ("engine.context-consistency", "appVersion"),
    ):
        for context in ctx.records(signal_id):
            fact = ctx.fact(signal_id, name, ctx=context)
            if fact is not None:
                agents.append(fact)
    for fact in agents:
        if isinstance(fact.value, str) and _HEADLESS_TOKEN in fact.value:
            note("headless-user-agent", fact)
            params["token"] = _HEADLESS_TOKEN
    for context in ctx.records("ext.automation"):
        token = ctx.fact("ext.automation", "headlessToken", ctx=context)
        if token is not None and token.value is True:
            note("headless-user-agent", token)
            params["token"] = _HEADLESS_TOKEN
    markers = ctx.fact("ext.automation", "globalMarkers")
    named = sorted(
        {item for item in markers.value if isinstance(item, str)} - _POLYFILL_GLOBALS
        if markers is not None and isinstance(markers.value, list)
        else ()
    )
    if named:
        note("automation-globals", markers)
        params["markers"] = named[:10]
    document_markers = ctx.fact("ext.automation", "documentMarkers")
    if (
        document_markers is not None
        and isinstance(document_markers.value, list)
        and document_markers.value
    ):
        note("automation-document-markers", document_markers)
    permission = ctx.fact("ext.automation", "notificationPermission")
    query = ctx.fact("ext.automation", "notificationQueryState")
    if _text(permission) == "denied" and _text(query) == "prompt":
        note("notification-permission-mismatch", permission, query)
    if found:
        return hit("automation-detected", {**params, "indicators": found}, *facts)
    return ok("no-traces", {}, *(fact for fact in (definition, markers) if fact is not None))


# ── R24 ──────────────────────────────────────────────────────────────────────────────────────────
# Input a page's own scripts do not synthesise: ``element.click()`` dispatches an untrusted
# ``click`` (downloads, file pickers, carousels), so click, dblclick and focus do not count.
_INPUT_EVENTS: Final = frozenset(
    {
        "pointerdown",
        "pointermove",
        "pointerup",
        "keydown",
        "keyup",
        "touchstart",
        "touchmove",
        "touchend",
        "touchcancel",
        "wheel",
    }
)


@rule(
    "R24",
    "bot-behavior",
    "Script-dispatched (untrusted) input events",
    ("bot",),
    "medium",
    ("behavior.page-activity",),
)
def _r24(ctx: RuleContext) -> Outcome:
    counts = ctx.fact("behavior.page-activity", "eventCounts")
    if counts is None or not isinstance(counts.value, Mapping):
        return skip(["behavior.page-activity/eventCounts"])
    by_type: dict[str, int] = {}
    for event, value in counts.value.items():
        if event in _INPUT_EVENTS and isinstance(value, Mapping):
            # A client may send any double: a sum of them past its range would have no JSON form.
            untrusted = int(min(_number_value(value.get("untrusted")) or 0, 2**53))
            if untrusted > 0:
                by_type[event] = untrusted
    params = {"untrustedEvents": sum(by_type.values()), "untrustedTypes": sorted(by_type)}
    if by_type:
        return hit("bot-behavior", {**params, "indicators": ["untrusted-events"]}, counts)
    return ok("human-like", params, counts)


# ── R25 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R25",
    "css-vs-js",
    "CSS-only probes and JavaScript disagree on a media feature",
    ("js-spoofing",),
    "high",
    ("css.nojs-probes", "css.media-queries"),
)
def _r25(ctx: RuleContext) -> Outcome:
    """The capture server decodes the probe loads into ``cssBits`` (derived/network.json, W4's
    css-probe-bits-v1 or -v2, which settles only container measurements): ``values`` maps probe
    ids to their condition. The media probes of catalog
    nunchi-css v1 and the JavaScript queries are pinned tables: no client string is parsed.
    ``controlsLoaded`` is not read: it is false when any control did not load, such as the
    srcdoc frame of the scrollbar measurement, and the decoder already leaves out every probe
    whose own control did not load. The media probes need ``control.background`` alone; without
    it they are absent, and nothing is compared.

    A session can hold several pages, and a device's state may change between them, as when it
    turns to dark mode. JavaScript's answers are one page's, so they are compared only when CSS
    loads of that page are among the decoded ones: the nonce of its payload must have requested
    ``control.background``. It has none when the page outlived its nonce's probe window, whose
    later loads are refused uncounted. Loads the session's budgets refused are counted, and any
    of them leaves no verdict."""
    bits = ctx.network("cssBits")
    matches = ctx.fact("css.media-queries", "matches")
    decoded = bits.value if bits is not None and isinstance(bits.value, Mapping) else None
    if decoded is None or matches is None or not isinstance(matches.value, Mapping):
        return skip(["network/cssBits", "css.media-queries/matches"])
    if ctx.dropped("css-probes"):
        return skip(["every CSS probe load (dropped)"], bits, finding="ambiguous-input")
    if (decoded.get("catalog"), decoded.get("version")) != CSS_CATALOG:
        return skip(["CSS probe catalog nunchi-css v1"], bits, finding="no-reference")
    page = ctx.evidence.record_nonces.get(("css.media-queries", matches.citation.ctx))
    if (*CSS_CATALOG, _CSS_BACKGROUND_BIT) not in ctx.evidence.css_hits.get(page, ()):
        return skip(["CSS probe loads of the page that ran the media queries"], bits, matches)
    values = decoded.get("values")
    if decoded.get("preload") is not False:
        # The client loads every URL (or none), so the bits carry no condition values.
        return skip(["interpretable CSS probe bits"], bits)
    if not isinstance(values, Mapping):
        return skip(["network/cssBits/values"], bits)
    css_true: dict[str, set[str]] = {}
    for probe, (feature, value) in _CSS_MEDIA_PROBES.items():
        if values.get(probe) is True:
            css_true.setdefault(feature, set()).add(value)
    js_true: dict[str, set[str]] = {}
    for feature, options in _JS_MEDIA_VALUES.items():
        for value in options:
            if matches.value.get(f"({feature}: {value})") is True:
                js_true.setdefault(feature, set()).add(value)
    compared = sorted(set(css_true) & set(js_true))
    if not compared:
        return skip(["media features probed on both sides"], bits, matches)
    mismatched = [name for name in compared if css_true[name].isdisjoint(js_true[name])]
    details = {"compared": compared, "mismatched": mismatched}
    if mismatched:
        return hit("css-js-mismatch", details, bits, matches)
    return ok("consistent", {"compared": compared}, bits, matches)


# ── Indicators (not plan §5.7 rows; they feed the verdicts) ───────────────────────────────────
@rule(
    "I01",
    "datacenter-ip",
    "Address from a hosting network",
    ("bot",),
    "medium",
    ("net.ip.intel",),
)
def _i01(ctx: RuleContext) -> Outcome:
    hosting = _hosting(ctx)
    if hosting is None:
        return skip(["net.ip.intel/hosting", "net.ip.intel/asnType"])
    details, cited = hosting
    if details["hosting"]:
        return hit("hosting-asn", details, *cited)
    return ok("not-hosting", details, *cited)


_ANONYMIZER_LISTS: Final = (("tor", "tor-exit"), ("vpn", "vpn-list"), ("proxy", "proxy-list"))


@rule(
    "I02",
    "anonymizer-ip",
    "Address on a Tor exit, VPN or proxy list",
    ("vpn", "proxy"),
    "info",
    ("net.ip.intel",),
)
def _i02(ctx: RuleContext) -> Outcome:
    # `null` means no list is configured for that field; `false`, a list without the address.
    known = {
        name: fact
        for name, _ in _ANONYMIZER_LISTS
        if (fact := ctx.fact("net.ip.intel", name)) is not None and isinstance(fact.value, bool)
    }
    if not known:
        return skip(["net.ip.intel/tor", "net.ip.intel/vpn", "net.ip.intel/proxy"])
    lists = sorted(name for name, fact in known.items() if fact.value is True)
    if not lists:
        return ok("not-listed", {"checked": sorted(known)}, *known.values())
    details: dict[str, Any] = {"lists": lists}
    org = ctx.fact("net.ip.intel", "asOrg")
    if _text(org) is not None:
        details["asOrg"] = org.value
    finding = next(finding for name, finding in _ANONYMIZER_LISTS if name in lists)
    return hit(finding, details, *(known[name] for name in lists), org)


@rule(
    "I03",
    "tampered-getters",
    "JavaScript replaced native getters or methods",
    ("privacy-protection", "anti-detect"),
    "info",
    ("engine.lie-detection",),
)
def _i03(ctx: RuleContext) -> Outcome:
    """Wrapping getters is what privacy browsers and extensions do, so it says neither that the
    browser is automated nor that it claims to be another one."""
    members = ctx.fact("engine.lie-detection", "members")
    to_string = ctx.fact("engine.lie-detection", "toStringNative")
    if (members is None or not isinstance(members.value, list)) and to_string is None:
        return skip(["engine.lie-detection/members"])
    tampered = _replaced(members)
    if to_string is not None and to_string.value is False:
        tampered.add("Function.prototype.toString")
    if tampered:
        return hit("getters-replaced", {"tampered": sorted(tampered)[:10]}, members, to_string)
    return ok("native", {}, members, to_string)
