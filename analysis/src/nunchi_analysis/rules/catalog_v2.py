"""The rules that rule set ``rules-v2`` adds to ``rules-v1``: R26 to R50 and indicators I04 to I07.

``rules-v2`` keeps every ``rules-v1`` rule as it is (same ids, same ``rule-<id>-v1``
implementations) and adds 25 consistency rules (plan §9 P3, "50 rules or more") and the
``standardized-values`` indicator, which recognises Firefox's resistFingerprinting mode
(``firefox-rfp`` in ``verdicts-v2``). Raw field names follow docs/proposals/W5-contract.md §5 and
the SDK collectors. Thresholds and tables are part of the rule versions: changing them means new
ids. I05 to I07 derive catalog entries E3, E4 and E6 (``ext.software-hints``,
``ext.vm-rdp-emulator``, ``ext.antidetect``) from signals already collected. See
analysis/docs/rules.md.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Mapping
from typing import Any, Final

from nunchi_analysis.evidence import record_context
from nunchi_analysis.normalize import (
    GPU_VENDOR_V2,
    UserAgent,
    font_probe,
    gpu_vendor,
    is_grease,
    webgl_identity,
)
from nunchi_analysis.rules.catalog import RULES_V1
from nunchi_analysis.rules.engine import Citation, Fact, Outcome, Rule, RuleContext, hit, ok, skip

__all__ = ["RULES_V2_ADDED"]

RULES_V2_ADDED: list[Rule] = []

# Version numbers are one to six ASCII digits, as in rules-v1 (catalog.py).
_CHROME_FULL: Final = re.compile(
    r"\b(?:Chrome|HeadlessChrome)/([0-9]{1,6})\.([0-9]{1,6})\.([0-9]{1,6})\.([0-9]{1,6})(?![0-9])",
    re.ASCII,
)
_CHROME_MAJOR: Final = re.compile(r"\b(?:Chrome|HeadlessChrome)/([0-9]{1,6})(?![0-9])", re.ASCII)
_MAJOR: Final = re.compile(r"([0-9]{1,6})(?![0-9])", re.ASCII)
# A structured-header string and its `v` parameter (RFC 8941), as Sec-CH-UA sends them.
_SF_BRAND: Final = re.compile(r'"((?:[^"\\]|\\.){0,256})"\s*;\s*v\s*=\s*"([^"]{0,64})"', re.ASCII)
# Chromium's GREASE brand (`Not A(Brand`, `Not)A;Brand`, `Not_A Brand`, older ` Not A;Brand`).
_GREASE_BRAND: Final = re.compile(r" ?Not.A.Brand", re.ASCII)
_HEADER_TEXT_MAX: Final = 2048
_WEBVIEW: Final = "; wv)"
_UNIX_OS: Final = frozenset({"macos", "ios", "ipados", "linux", "android", "chromeos"})
_TCP_TIMESTAMP: Final = 8


def rule(
    ref: str,
    rule_id: str,
    title: str,
    targets: Iterable[str],
    severity: str,
    inputs: Iterable[str],
) -> Callable[[Callable[[RuleContext], Outcome]], Callable[[RuleContext], Outcome]]:
    def decorate(check: Callable[[RuleContext], Outcome]) -> Callable[[RuleContext], Outcome]:
        RULES_V2_ADDED.append(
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


def _text(fact: Fact | None) -> str | None:
    return fact.value if fact is not None and isinstance(fact.value, str) else None


def _number(fact: Fact | None) -> float | None:
    if fact is None or isinstance(fact.value, bool) or not isinstance(fact.value, (int, float)):
        return None
    return float(fact.value)


def _flag(fact: Fact | None) -> bool | None:
    return fact.value if fact is not None and isinstance(fact.value, bool) else None


def _major(text: Any) -> int | None:
    if not isinstance(text, str):
        return None
    match = _MAJOR.match(text.strip())
    return int(match.group(1)) if match else None


def _ua_major(ua: UserAgent, ua_text: str) -> int | None:
    if ua.engine == "blink":
        match = _CHROME_MAJOR.search(ua_text)
        return int(match.group(1)) if match else None
    return ua.browser_major


def _brand_list(fact: Fact | None) -> list[tuple[str, str]] | None:
    """``[{brand, version}]`` of ``NavigatorUAData`` as pairs; ``None`` when not a list."""
    if fact is None or not isinstance(fact.value, list):
        return None
    out: list[tuple[str, str]] = []
    for item in fact.value:
        if isinstance(item, Mapping):
            brand, version = item.get("brand"), item.get("version")
            if isinstance(brand, str) and isinstance(version, str):
                out.append((brand, version))
    return out


def _uach_brands(ctx: RuleContext) -> tuple[list[tuple[str, str]], Fact] | None:
    fact = ctx.fact("env.uach", "brands")
    brands = _brand_list(fact)
    if fact is None or brands is None:
        return None
    return brands, fact


def _matches(ctx: RuleContext) -> Fact | None:
    fact = ctx.fact("css.media-queries", "matches")
    return fact if fact is not None and isinstance(fact.value, Mapping) else None


def _query(matches: Fact, query: str) -> bool | None:
    value = matches.value.get(query)
    return value if isinstance(value, bool) else None


def _secure_transport(ctx: RuleContext) -> Fact | None:
    """The TLS ClientHello of the session's connection: headers that browsers send only to
    secure origins (Sec-Fetch-*, client hints) are expected only over TLS."""
    return ctx.fact("net.tls.clienthello", "cipherSuites") or ctx.fact(
        "net.tls.clienthello", "extensions"
    )


def _header_complete(ctx: RuleContext) -> Fact | None:
    """``complete`` of the navigation's header record when it is ``true``: a missing header
    means something only when the server saw the whole header block."""
    fact = ctx.fact("net.http.headers", "complete")
    return fact if fact is not None and fact.value is True else None


_ELECTRON: Final = re.compile(r"\bElectron/[0-9]", re.ASCII)


def _chromium_embedder(ctx: RuleContext, ua_text: str) -> bool:
    """Whether a ``chrome`` user agent comes from a Chromium embedder rather than Google Chrome:
    an Android WebView (``; wv)``), an Electron app (``Electron/``), or a browser whose UA-CH
    brands are Chromium's alone (Electron, CEF and other embedders name no product). Embedders
    keep the full version, may leave ``window.chrome`` out and may send no client hints."""
    if _WEBVIEW in ua_text or _ELECTRON.search(ua_text):
        return True
    uach = _uach_brands(ctx)
    if uach is None or not uach[0]:
        return False
    names = {brand for brand, _ in uach[0] if not _GREASE_BRAND.fullmatch(brand)}
    return names == {"Chromium"}


# ── R26 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R26",
    "ua-vs-uach-brands",
    "UA-CH brands contradict the user agent's engine or Chromium version",
    ("ua-spoofing",),
    "high",
    ("env.navigator", "env.uach"),
)
def _r26(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    uach = _uach_brands(ctx)
    if claimed is None or uach is None:
        return skip(["env.navigator/userAgent", "env.uach/brands"])
    ua, ua_fact = claimed
    brands, brands_fact = uach
    if not brands:
        return skip(["env.uach/brands"], ua_fact, brands_fact)
    if ua.engine in ("gecko", "webkit"):
        # Only Chromium implements navigator.userAgentData.
        return hit("uach-on-non-chromium", {"engine": ua.engine}, ua_fact, brands_fact)
    if not ua.chromium:
        return ok("not-applicable", {"uaBrowser": ua.browser}, ua_fact)
    ua_major = _ua_major(ua, ua_fact.value)
    chromium = next((_major(v) for b, v in brands if b == "Chromium"), None)
    if ua_major is None or chromium is None:
        return skip(["Chromium brand version"], ua_fact, brands_fact)
    details = {"uaMajor": ua_major, "brandMajor": chromium}
    if ua_major != chromium:
        return hit("uach-version-mismatch", details, ua_fact, brands_fact)
    return ok("consistent", details, ua_fact, brands_fact)


# ── R27 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R27",
    "uach-mobile-vs-ua",
    "UA-CH mobile flag differs from the user agent's Mobile token",
    ("ua-spoofing",),
    "medium",
    ("env.navigator", "env.uach"),
)
def _r27(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    mobile = ctx.fact("env.uach", "mobile")
    if claimed is None or _flag(mobile) is None:
        return skip(["env.navigator/userAgent", "env.uach/mobile"])
    ua, ua_fact = claimed
    if not ua.chromium:
        return ok("not-applicable", {"uaBrowser": ua.browser}, ua_fact)
    token = " Mobile" in ua_fact.value
    details = {"uaMobile": token, "uachMobile": mobile.value}  # type: ignore[union-attr]
    if token != mobile.value:  # type: ignore[union-attr]
        return hit("uach-mobile-mismatch", details, ua_fact, mobile)
    return ok("consistent", details, ua_fact, mobile)


# ── R28 ──────────────────────────────────────────────────────────────────────────────────────────
def _sec_ch_ua(text: str) -> set[tuple[str, str]]:
    return {
        (re.sub(r"\\(.)", r"\1", brand), version)
        for brand, version in _SF_BRAND.findall(text[:_HEADER_TEXT_MAX])
    }


@rule(
    "R28",
    "sec-ch-ua-vs-js",
    "Sec-CH-UA header brands differ from navigator.userAgentData brands",
    ("ua-spoofing",),
    "high",
    ("net.http.headers", "env.uach"),
)
def _r28(ctx: RuleContext) -> Outcome:
    header = ctx.header("sec-ch-ua")
    uach = _uach_brands(ctx)
    if header is None or uach is None:
        return skip(["net.http.headers/sec-ch-ua", "env.uach/brands"])
    brands, brands_fact = uach
    sent = _sec_ch_ua(header.value)
    if not sent or not brands:
        return skip(["parsable brands"], header, brands_fact)
    js = set(brands)
    details = {
        "headerOnly": sorted(f"{b};{v}" for b, v in sent - js),
        "jsOnly": sorted(f"{b};{v}" for b, v in js - sent),
    }
    if sent != js:
        return hit("sec-ch-ua-mismatch", details, header, brands_fact)
    return ok("consistent", {}, header, brands_fact)


# ── R29 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R29",
    "http-ua-vs-js-ua",
    "The User-Agent header differs from navigator.userAgent",
    ("ua-spoofing",),
    "high",
    ("net.http.headers", "env.navigator"),
)
def _r29(ctx: RuleContext) -> Outcome:
    header = ctx.header("user-agent")
    js = ctx.fact("env.navigator", "userAgent")
    if _text(header) is None or not _text(js):
        return skip(["net.http.headers/user-agent", "env.navigator/userAgent"])
    if header.value != js.value:  # type: ignore[union-attr]
        return hit("http-ua-differs", {}, header, js)
    return ok("consistent", {}, header, js)


# ── R30 ──────────────────────────────────────────────────────────────────────────────────────────
_VENDORS: Final = {"gecko": "", "blink": "Google Inc.", "webkit": "Apple Computer, Inc."}


@rule(
    "R30",
    "vendor-vs-engine",
    "navigator.vendor belongs to another browser engine",
    ("ua-spoofing",),
    "high",
    ("env.navigator",),
)
def _r30(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    vendor = ctx.fact("env.navigator", "vendor")
    if claimed is None or _text(vendor) is None:
        return skip(["env.navigator/userAgent", "env.navigator/vendor"])
    ua, ua_fact = claimed
    expected = _VENDORS.get(ua.engine or "")
    if expected is None:
        return skip(["engine"], ua_fact, finding="no-reference")
    details = {"engine": ua.engine, "expected": expected, "observed": vendor.value}  # type: ignore[union-attr]
    if vendor.value != expected:  # type: ignore[union-attr]
        return hit("vendor-mismatch", details, ua_fact, vendor)
    return ok("consistent", details, ua_fact, vendor)


# ── R31 ──────────────────────────────────────────────────────────────────────────────────────────
_PRODUCT_SUBS: Final = {"gecko": "20100101", "blink": "20030107", "webkit": "20030107"}


@rule(
    "R31",
    "product-sub-vs-engine",
    "navigator.productSub belongs to another browser engine",
    ("ua-spoofing",),
    "high",
    ("env.navigator",),
)
def _r31(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    product_sub = ctx.fact("env.navigator", "productSub")
    if claimed is None or _text(product_sub) is None:
        return skip(["env.navigator/userAgent", "env.navigator/productSub"])
    ua, ua_fact = claimed
    expected = _PRODUCT_SUBS.get(ua.engine or "")
    if expected is None:
        return skip(["engine"], ua_fact, finding="no-reference")
    details = {"engine": ua.engine, "expected": expected, "observed": product_sub.value}  # type: ignore[union-attr]
    if product_sub.value != expected:  # type: ignore[union-attr]
        return hit("product-sub-mismatch", details, ua_fact, product_sub)
    return ok("consistent", details, ua_fact, product_sub)


# ── R32 ──────────────────────────────────────────────────────────────────────────────────────────
def _oscpu_os(oscpu: str) -> str | None:
    if oscpu.startswith("Windows"):
        return "windows"
    if "Mac OS X" in oscpu:
        return "macos"
    if oscpu.startswith("Linux"):
        return "linux"
    return None


@rule(
    "R32",
    "oscpu-vs-engine",
    "navigator.oscpu outside Gecko, or naming another OS than the user agent",
    ("ua-spoofing",),
    "high",
    ("env.navigator",),
)
def _r32(ctx: RuleContext) -> Outcome:
    """``oscpu`` exists only in Firefox. Firefox for Android reports ``Linux …`` too."""
    claimed = ctx.claimed_ua()
    oscpu = ctx.fact("env.navigator", "oscpu")
    if claimed is None:
        return skip(["env.navigator/userAgent"])
    ua, ua_fact = claimed
    text = _text(oscpu)
    if ua.engine in ("blink", "webkit"):
        if text is not None:
            return hit("oscpu-outside-gecko", {"engine": ua.engine}, ua_fact, oscpu)
        return ok("consistent", {"engine": ua.engine}, ua_fact)
    if ua.engine != "gecko" or text is None or ua.os is None:
        return skip(["env.navigator/oscpu"], ua_fact)
    family = _oscpu_os(text)
    if family is None:
        return skip(["env.navigator/oscpu"], ua_fact, oscpu, finding="no-reference")
    ua_family = "linux" if ua.os == "android" else ua.os
    details = {"oscpuOs": family, "uaOs": ua.os}
    if family != ua_family:
        return hit("oscpu-os-mismatch", details, ua_fact, oscpu)
    return ok("consistent", details, ua_fact, oscpu)


# ── R33 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R33",
    "chromium-apis-vs-engine",
    "Chromium-only APIs (deviceMemory, performance.memory) outside Chromium",
    ("ua-spoofing",),
    "high",
    ("env.navigator", "env.hardware"),
)
def _r33(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    if claimed is None:
        return skip(["env.navigator/userAgent"])
    ua, ua_fact = claimed
    if ua.engine not in ("gecko", "webkit"):
        return ok("not-applicable", {"engine": ua.engine}, ua_fact)
    record = ctx.record("env.hardware")
    if record is None or not record.ok:
        return skip(["env.hardware"], ua_fact)
    found = {
        name: fact
        for name in ("deviceMemory", "jsHeapSizeLimit")
        if _number(fact := ctx.fact("env.hardware", name)) is not None
    }
    if found:
        return hit(
            "chromium-only-api", {"engine": ua.engine, "apis": sorted(found)}, ua_fact,
            *found.values(),
        )  # fmt: skip
    return ok("consistent", {"engine": ua.engine}, ua_fact)


# ── R34 ──────────────────────────────────────────────────────────────────────────────────────────
def _mobile_os(ua: UserAgent) -> bool:
    return ua.os in ("ios", "android") and ua.mobile


@rule(
    "R34",
    "touch-vs-mobile-ua",
    "A phone user agent without touch points",
    ("ua-spoofing", "emulation"),
    "medium",
    ("env.navigator", "env.hardware"),
)
def _r34(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    touch = ctx.fact("env.hardware", "maxTouchPoints")
    points = _number(touch)
    if claimed is None or points is None:
        return skip(["env.navigator/userAgent", "env.hardware/maxTouchPoints"])
    ua, ua_fact = claimed
    if not _mobile_os(ua):
        return ok("not-applicable", {"uaOs": ua.os}, ua_fact)
    details = {"uaOs": ua.os, "maxTouchPoints": int(points)}
    if points <= 0:
        return hit("mobile-without-touch", details, ua_fact, touch)
    return ok("consistent", details, ua_fact, touch)


# ── R35 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R35",
    "pointer-vs-mobile-ua",
    "A phone user agent whose primary pointer is fine (a mouse)",
    ("ua-spoofing", "emulation"),
    "low",
    ("env.navigator", "css.media-queries"),
)
def _r35(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    matches = _matches(ctx)
    if claimed is None or matches is None:
        return skip(["env.navigator/userAgent", "css.media-queries/matches"])
    ua, ua_fact = claimed
    if not _mobile_os(ua):
        return ok("not-applicable", {"uaOs": ua.os}, ua_fact)
    fine, coarse = _query(matches, "(pointer: fine)"), _query(matches, "(pointer: coarse)")
    if fine is None or coarse is None:
        return skip(["css.media-queries/matches/(pointer)"], ua_fact, matches)
    if fine and not coarse:
        return hit("mobile-with-fine-pointer", {"uaOs": ua.os}, ua_fact, matches)
    return ok("consistent", {"uaOs": ua.os}, ua_fact, matches)


# ── R36 ──────────────────────────────────────────────────────────────────────────────────────────
_DPR_TOLERANCE: Final = 0.05  # the CSS search steps by 0.01 dppx and rounds down


@rule(
    "R36",
    "dpr-vs-css-resolution",
    "devicePixelRatio differs from the CSS resolution media feature",
    ("js-spoofing",),
    "medium",
    ("env.screen", "css.media-queries"),
)
def _r36(ctx: RuleContext) -> Outcome:
    dpr_fact = ctx.fact("env.screen", "devicePixelRatio")
    css_fact = ctx.fact("css.media-queries", "resolutionDppx")
    dpr, css = _number(dpr_fact), _number(css_fact)
    if dpr is None or css is None or dpr <= 0 or css <= 0:
        return skip(["env.screen/devicePixelRatio", "css.media-queries/resolutionDppx"])
    details = {"devicePixelRatio": round(dpr, 4), "resolutionDppx": round(css, 2)}
    if abs(dpr - css) > _DPR_TOLERANCE:
        return hit("dpr-resolution-mismatch", details, dpr_fact, css_fact)
    return ok("consistent", details, dpr_fact, css_fact)


# ── R37 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R37",
    "color-depth-vs-css",
    "screen.colorDepth differs from the CSS color media feature",
    ("js-spoofing",),
    "low",
    ("env.screen", "css.media-queries"),
)
def _r37(ctx: RuleContext) -> Outcome:
    """``(color: N)`` is bits per color component; ``colorDepth`` counts three components, and
    some systems report 32 for 24-bit color with alpha."""
    depth_fact = ctx.fact("env.screen", "colorDepth")
    bits_fact = ctx.fact("css.media-queries", "colorBits")
    depth, bits = _number(depth_fact), _number(bits_fact)
    if depth is None or bits is None or depth <= 0 or bits <= 0:
        return skip(["env.screen/colorDepth", "css.media-queries/colorBits"])
    details = {"colorDepth": int(depth), "colorBits": int(bits)}
    if depth == bits * 3 or (bits == 8 and depth == 32):
        return ok("consistent", details, depth_fact, bits_fact)
    return hit("color-depth-mismatch", details, depth_fact, bits_fact)


# ── R38 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R38",
    "headless-uach-brand",
    "UA-CH brands name HeadlessChrome while the user agent does not",
    ("headless", "automation"),
    "medium",
    ("env.navigator", "env.uach"),
)
def _r38(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    uach = _uach_brands(ctx)
    extra = ctx.fact("env.uach", "highEntropyExtra", "fullVersionList")
    if claimed is None or uach is None:
        return skip(["env.navigator/userAgent", "env.uach/brands"])
    ua, ua_fact = claimed
    brands, brands_fact = uach
    full = _brand_list(extra) or []
    if ua.headless:
        return ok("not-applicable", {"uaHeadless": True}, ua_fact)
    named = sorted({b for b, _ in (*brands, *full) if b == "HeadlessChrome"})
    if named:
        return hit("headless-brand", {"brands": named}, ua_fact, brands_fact, extra)
    return ok("no-headless-brand", {}, ua_fact, brands_fact)


# ── R39 ──────────────────────────────────────────────────────────────────────────────────────────
def _h2_window(ctx: RuleContext) -> tuple[int, Fact] | None:
    akamai = ctx.network("akamaiH2")
    if akamai is not None and isinstance(akamai.value, str):
        parts = akamai.value.split("|")
        if len(parts) >= 2 and re.fullmatch("[0-9]{1,10}", parts[1], re.ASCII):
            return int(parts[1]), akamai
    updates = ctx.fact("net.http2.frames", "windowUpdates")
    if updates is not None and isinstance(updates.value, list):
        for item in updates.value:
            if isinstance(item, Mapping) and item.get("streamId") == 0:
                increment = item.get("increment")
                if isinstance(increment, int) and not isinstance(increment, bool):
                    return increment, updates
                break
    return None


@rule(
    "R39",
    "h2-window-vs-engine",
    "The HTTP/2 connection window update belongs to another browser engine",
    ("spoofing",),
    "medium",
    ("env.navigator", "net.http2.frames"),
)
def _r39(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    window = _h2_window(ctx)
    if claimed is None or window is None:
        return skip(["env.navigator/userAgent", "net.http2.frames/windowUpdates"])
    ua, ua_fact = claimed
    expected = ctx.reference.h2_window_increments.get(ua.engine or "")
    if expected is None:
        return skip(["engine"], ua_fact, finding="no-reference")
    increment, fact = window
    details = {"engine": ua.engine, "expected": expected, "observed": increment}
    if increment != expected:
        return hit("h2-window-mismatch", details, ua_fact, fact)
    return ok("consistent", details, ua_fact, fact)


# ── R40 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R40",
    "tls-grease-vs-engine",
    "A Firefox user agent with a GREASE TLS ClientHello",
    ("automation", "spoofing"),
    "medium",
    ("env.navigator", "net.tls.clienthello"),
)
def _r40(ctx: RuleContext) -> Outcome:
    """Firefox's NSS sends no GREASE values (RFC 8701), so a GREASE ClientHello under a Firefox
    user agent comes from another TLS stack."""
    claimed = ctx.claimed_ua()
    ciphers = ctx.fact("net.tls.clienthello", "cipherSuites")
    extensions = ctx.fact("net.tls.clienthello", "extensions")
    if claimed is None or (ciphers is None and extensions is None):
        return skip(["env.navigator/userAgent", "net.tls.clienthello/cipherSuites"])
    ua, ua_fact = claimed
    if ua.engine != "gecko":
        return ok("not-applicable", {"engine": ua.engine}, ua_fact)
    codes = [
        code
        for fact in (ciphers, extensions)
        if fact is not None and isinstance(fact.value, list)
        for code in fact.value
    ]
    if any(is_grease(code) for code in codes):
        return hit("gecko-with-grease", {"engine": "gecko"}, ua_fact, ciphers, extensions)
    return ok("no-grease", {"engine": "gecko"}, ua_fact, ciphers, extensions)


# ── R41 ──────────────────────────────────────────────────────────────────────────────────────────
# First version of each engine that sends Sec-Fetch-* metadata on navigations.
_SEC_FETCH_SINCE: Final = {"blink": 80, "gecko": 90}
_SEC_FETCH_SAFARI: Final = (16, 4)


def _sends_sec_fetch(ua: UserAgent, ua_text: str) -> bool | None:
    if ua.engine == "webkit":
        if ua.browser not in (None, "safari") or not ua.browser_version:
            return None
        first, _, rest = ua.browser_version.partition(".")
        head = rest.split(".")[0]
        if not first.isascii() or not first.isdigit() or len(first) > 6:
            return None
        version = (
            int(first),
            int(head) if head.isascii() and head.isdigit() and len(head) <= 6 else 0,
        )
        return version >= _SEC_FETCH_SAFARI
    since = _SEC_FETCH_SINCE.get(ua.engine or "")
    major = _ua_major(ua, ua_text)
    if since is None or major is None:
        return None
    return major >= since


@rule(
    "R41",
    "sec-fetch-missing",
    "A modern browser's navigation without Sec-Fetch metadata headers",
    ("automation", "http-client"),
    "medium",
    ("env.navigator", "net.http.headers", "net.tls.clienthello"),
)
def _r41(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    complete = _header_complete(ctx)
    tls = _secure_transport(ctx)
    if claimed is None or complete is None or tls is None:
        return skip(["env.navigator/userAgent", "net.http.headers/complete", "net.tls.clienthello"])
    ua, ua_fact = claimed
    expected = _sends_sec_fetch(ua, ua_fact.value)
    if expected is None:
        return skip(["engine version"], ua_fact, finding="no-reference")
    if not expected:
        return ok("not-applicable", {"engine": ua.engine}, ua_fact)
    present = [
        name
        for name in ("sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest")
        if ctx.header(name) is not None
    ]
    if not present:
        return hit("sec-fetch-missing", {"engine": ua.engine}, ua_fact, complete, tls)
    return ok("present", {"engine": ua.engine, "headers": present}, ua_fact, complete)


# ── R42 ──────────────────────────────────────────────────────────────────────────────────────────
_CLIENT_HINTS_SINCE: Final = 90


@rule(
    "R42",
    "client-hints-missing",
    "A Chromium user agent whose navigation sent no Sec-CH-UA",
    ("automation", "http-client"),
    "medium",
    ("env.navigator", "net.http.headers", "net.tls.clienthello"),
)
def _r42(ctx: RuleContext) -> Outcome:
    """Chromium sends Sec-CH-UA on every secure request from version 90. Android WebView is left
    out: its in-app browsers send none before version 117 or with a replaced user agent."""
    claimed = ctx.claimed_ua()
    complete = _header_complete(ctx)
    tls = _secure_transport(ctx)
    if claimed is None or complete is None or tls is None:
        return skip(["env.navigator/userAgent", "net.http.headers/complete", "net.tls.clienthello"])
    ua, ua_fact = claimed
    major = _ua_major(ua, ua_fact.value)
    if not ua.chromium or major is None or major < _CLIENT_HINTS_SINCE:
        return ok("not-applicable", {"uaBrowser": ua.browser}, ua_fact)
    if _WEBVIEW in ua_fact.value:
        # Android WebView sends client hints only from version 117, and not at all when the app
        # replaces the whole user agent (in-app browsers do).
        return ok("not-applicable", {"uaBrowser": ua.browser, "webview": True}, ua_fact)
    header = ctx.header("sec-ch-ua")
    if header is None:
        return hit("client-hints-missing", {"uaMajor": major}, ua_fact, complete, tls)
    return ok("present", {"uaMajor": major}, ua_fact, header)


def _brave(ctx: RuleContext) -> bool:
    traces = ctx.evidence.raw("env.privacy-traces")
    return isinstance(traces, Mapping) and (
        traces.get("brave") is True or traces.get("isBrave") is True
    )


# ── R43 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R43",
    "pdf-viewer-vs-plugins",
    "navigator.pdfViewerEnabled disagrees with the plugin list",
    ("headless", "automation"),
    "medium",
    ("env.navigator", "ext.automation"),
)
def _r43(ctx: RuleContext) -> Outcome:
    """Browsers that implement ``pdfViewerEnabled`` list the five standard PDF plugins exactly
    when it is ``true`` and no plugin otherwise (HTML, "navigator.plugins")."""
    enabled = ctx.fact("env.navigator", "pdfViewerEnabled")
    if _flag(enabled) is None:
        return skip(["env.navigator/pdfViewerEnabled"])
    claimed = ctx.claimed_ua()
    if claimed is not None and claimed[0].os in ("ios", "ipados"):
        # Not checked on iOS and iPadOS, where Safari's plugin list was not observed.
        return ok("not-applicable", {"uaOs": claimed[0].os}, claimed[1])
    plugins = ctx.fact("env.navigator", "plugins")
    count: int | None = None
    if plugins is not None and isinstance(plugins.value, list):
        count = len(plugins.value)
    else:
        plugins = ctx.fact("ext.automation", "pluginsLength")
        count = int(n) if (n := _number(plugins)) is not None else None
    if count is None:
        return skip(["env.navigator/plugins", "ext.automation/pluginsLength"], enabled)
    details = {"pdfViewerEnabled": enabled.value, "plugins": count}  # type: ignore[union-attr]
    if not enabled.value and count > 0 and _brave(ctx):  # type: ignore[union-attr]
        # Brave adds made-up plugins to the list (farbling), whatever the PDF viewer setting.
        return ok("not-applicable", {**details, "brave": True}, enabled, plugins)
    if (enabled.value and count == 0) or (not enabled.value and count > 0):  # type: ignore[union-attr]
        return hit("pdf-plugins-mismatch", details, enabled, plugins)
    return ok("consistent", details, enabled, plugins)


# ── R44 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R44",
    "chrome-object-missing",
    "Desktop Chrome without window.chrome",
    ("headless", "automation"),
    "medium",
    ("env.navigator", "ext.automation"),
)
def _r44(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    record = ctx.record("ext.automation")
    if claimed is None or record is None or not record.ok or not isinstance(record.raw, Mapping):
        return skip(["env.navigator/userAgent", "ext.automation/chromeKeys"])
    ua, ua_fact = claimed
    if ua.browser != "chrome" or ua.engine != "blink" or ua.mobile or ua.os == "android":
        return ok("not-applicable", {"uaBrowser": ua.browser}, ua_fact)
    if _chromium_embedder(ctx, ua_fact.value):
        return ok("not-applicable", {"uaBrowser": ua.browser, "embedder": True}, ua_fact)
    if "chromeKeys" not in record.raw:
        return skip(["ext.automation/chromeKeys"], ua_fact)
    keys = ctx.fact("ext.automation", "chromeKeys")
    if keys is None:
        # The collector reports `null` when window.chrome is not an object.
        absent = Citation("ext.automation", record_context(record), "/raw/chromeKeys", None)
        return hit("chrome-object-missing", {}, ua_fact, absent)
    return ok("present", {}, ua_fact, keys)


# ── R45 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R45",
    "touch-points-vs-any-pointer",
    "maxTouchPoints disagrees with the any-pointer: coarse media feature",
    ("js-spoofing", "emulation"),
    "low",
    ("env.navigator", "env.hardware", "css.media-queries"),
)
def _r45(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    touch = ctx.fact("env.hardware", "maxTouchPoints")
    matches = _matches(ctx)
    points = _number(touch)
    if claimed is None or points is None or matches is None:
        return skip(["env.hardware/maxTouchPoints", "css.media-queries/matches"])
    ua, ua_fact = claimed
    if ua.engine == "gecko":
        # Firefox can hide touch support from one API and not the other (resistFingerprinting).
        return ok("not-applicable", {"engine": ua.engine}, ua_fact)
    coarse = _query(matches, "(any-pointer: coarse)")
    if coarse is None:
        return skip(["css.media-queries/matches/(any-pointer: coarse)"], touch, matches)
    details = {"maxTouchPoints": int(points), "anyPointerCoarse": coarse}
    if (points > 0) != coarse:
        return hit("touch-pointer-mismatch", details, touch, matches, ua_fact)
    return ok("consistent", details, touch, matches)


# ── R46 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R46",
    "orientation-vs-screen",
    "screen.orientation contradicts the screen's width and height",
    ("js-spoofing",),
    "low",
    ("env.navigator", "env.screen"),
)
def _r46(ctx: RuleContext) -> Outcome:
    claimed = ctx.claimed_ua()
    kind = ctx.fact("env.screen", "orientationType")
    width_fact, height_fact = ctx.fact("env.screen", "width"), ctx.fact("env.screen", "height")
    width, height = _number(width_fact), _number(height_fact)
    if claimed is None or _text(kind) is None or width is None or height is None:
        return skip(["env.screen/orientationType", "env.screen/width", "env.screen/height"])
    ua, ua_fact = claimed
    if ua.os in ("ios", "ipados") or ua.engine == "gecko":
        # iOS keeps screen.width/height in portrait; Firefox's resistFingerprinting reports the
        # window as the screen with a fixed orientation.
        return ok("not-applicable", {"uaOs": ua.os, "engine": ua.engine}, ua_fact)
    if width == height or not kind.value.startswith(("landscape", "portrait")):  # type: ignore[union-attr]
        return ok("not-applicable", {}, kind)
    landscape = kind.value.startswith("landscape")  # type: ignore[union-attr]
    details = {"orientationType": kind.value, "width": int(width), "height": int(height)}  # type: ignore[union-attr]
    if landscape != (width > height):
        return hit("orientation-mismatch", details, kind, width_fact, height_fact)
    return ok("consistent", details, kind, width_fact, height_fact)


# ── R47 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R47",
    "uach-model-vs-platform",
    "A UA-CH device model outside Android",
    ("ua-spoofing",),
    "low",
    ("env.uach",),
)
def _r47(ctx: RuleContext) -> Outcome:
    model = ctx.fact("env.uach", "highEntropy", "model")
    platform = ctx.fact("env.uach", "highEntropy", "platform") or ctx.fact("env.uach", "platform")
    if _text(model) is None or not _text(platform):
        return skip(["env.uach/highEntropy/model", "env.uach/platform"])
    details = {"platform": platform.value, "model": bool(model.value)}  # type: ignore[union-attr]
    if model.value and platform.value != "Android":  # type: ignore[union-attr]
        return hit("model-outside-android", details, model, platform)
    return ok("consistent", details, model, platform)


# ── R48 ──────────────────────────────────────────────────────────────────────────────────────────
_REDUCED_SINCE: Final = 120  # every Chrome platform sends the reduced user agent
_FROZEN_TOKENS: Final = {
    "windows": "(Windows NT 10.0; Win64; x64)",
    "macos": "(Macintosh; Intel Mac OS X 10_15_7)",
    "linux": "(X11; Linux x86_64)",
    "android": "(Linux; Android 10; K)",
}


@rule(
    "R48",
    "frozen-ua-tokens",
    "A recent Chrome user agent without the reduced (frozen) tokens",
    ("ua-spoofing",),
    "medium",
    ("env.navigator",),
)
def _r48(ctx: RuleContext) -> Outcome:
    """Chrome freezes its user agent (UA reduction): the platform token is fixed per OS and the
    version is ``major.0.0.0``. A hand-made or stale string keeps the old detail."""
    claimed = ctx.claimed_ua()
    if claimed is None:
        return skip(["env.navigator/userAgent"])
    ua, ua_fact = claimed
    text = ua_fact.value
    match = _CHROME_FULL.search(text)
    if ua.browser != "chrome" or ua.engine != "blink" or match is None:
        return ok("not-applicable", {"uaBrowser": ua.browser}, ua_fact)
    if _chromium_embedder(ctx, text):
        # WebView, Electron and CEF report their full Chromium version.
        return ok("not-applicable", {"uaBrowser": ua.browser, "embedder": True}, ua_fact)
    major = int(match.group(1))
    if major < _REDUCED_SINCE:
        return ok("not-applicable", {"uaMajor": major}, ua_fact)
    unfrozen: list[str] = []
    if match.group(2, 3, 4) != ("0", "0", "0"):
        unfrozen.append("version")
    token = _FROZEN_TOKENS.get(ua.os or "")
    if token is not None and token not in text:
        unfrozen.append("platform")
    details = {"uaMajor": major, "uaOs": ua.os}
    if unfrozen:
        return hit("unreduced-user-agent", {**details, "tokens": unfrozen}, ua_fact)
    return ok("reduced", details, ua_fact)


# ── R49 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R49",
    "tcp-timestamps-vs-os",
    "TCP SYN timestamps option contradicts the user agent's OS",
    ("proxy", "vm", "spoofing"),
    "low",
    ("env.navigator", "net.tcp.syn"),
)
def _r49(ctx: RuleContext) -> Outcome:
    """Windows leaves the TCP timestamps option (kind 8) out of its SYN by default; Linux,
    Android and Apple systems send it."""
    claimed = ctx.claimed_ua()
    kinds = ctx.fact("net.tcp.syn", "optionKinds")
    if (
        claimed is None
        or claimed[0].os is None
        or kinds is None
        or not isinstance(kinds.value, list)
    ):
        return skip(["env.navigator/userAgent", "net.tcp.syn/optionKinds"])
    ua, ua_fact = claimed
    if not kinds.value:
        return skip(["net.tcp.syn/optionKinds"], kinds)
    timestamps = _TCP_TIMESTAMP in kinds.value
    details = {"uaOs": ua.os, "timestamps": timestamps}
    if ua.os == "windows" and timestamps:
        return hit("tcp-timestamps-on-windows", details, ua_fact, kinds)
    if ua.os in _UNIX_OS and not timestamps:
        return hit("tcp-timestamps-missing", details, ua_fact, kinds)
    return ok("consistent", details, ua_fact, kinds)


# ── R50 ──────────────────────────────────────────────────────────────────────────────────────────
@rule(
    "R50",
    "uach-brand-versions",
    "UA-CH full versions disagree with the brands, or no GREASE brand",
    ("ua-spoofing",),
    "medium",
    ("env.uach",),
)
def _r50(ctx: RuleContext) -> Outcome:
    uach = _uach_brands(ctx)
    if uach is None or not uach[0]:
        return skip(["env.uach/brands"])
    brands, brands_fact = uach
    if not any(_GREASE_BRAND.fullmatch(brand) for brand, _ in brands):
        return hit("no-grease-brand", {"brands": sorted(b for b, _ in brands)}, brands_fact)
    extra = ctx.fact("env.uach", "highEntropyExtra", "fullVersionList")
    full = _brand_list(extra)
    if not full:
        return ok("grease-present", {}, brands_fact)
    majors = {brand: _major(version) for brand, version in brands}
    differing = sorted(
        brand
        for brand, version in full
        if brand in majors and majors[brand] is not None and _major(version) != majors[brand]
    )
    if differing:
        return hit("full-version-mismatch", {"brands": differing}, brands_fact, extra)
    return ok("consistent", {}, brands_fact, extra)


# ── Indicator I04: Firefox resistFingerprinting ──────────────────────────────────────────────────
_RFP_ZONES: Final = frozenset({"UTC", "Etc/UTC", "Etc/GMT", "GMT", "Atlantic/Reykjavik"})
_RFP_MIN_CHECKED: Final = 3
_RFP_MIN_FOUND: Final = 3


def _rfp_cores(ctx: RuleContext, ua: UserAgent) -> int | None:
    """The core count resistFingerprinting reports for this Firefox version and OS."""
    major = ua.browser_major
    if major is None:
        return None
    for since, by_os in ctx.reference.rfp_cores:
        if major >= since:
            value = by_os.get(ua.os or "", by_os.get("*"))
            return value if isinstance(value, int) else None
    return None


@rule(
    "I04",
    "standardized-values",
    "WebGL, screen, time zone, cores and voices report the standard values of resistFingerprinting",
    ("privacy-protection",),
    "info",
    ("env.navigator", "render.webgl-params", "env.screen", "env.intl", "env.hardware",
     "audio.speech-voices"),
)  # fmt: skip
def _i04(ctx: RuleContext) -> Outcome:
    """Firefox's resistFingerprinting (and Tor Browser) replace values with fixed ones: the WebGL
    renderer is ``Mozilla``, the screen is the window (available area included), the time zone
    is UTC (or Atlantic/Reykjavik), the core count is a fixed number and no speech voice is
    listed. The renderer is required: a normal Firefox reports a sanitized GPU name, while a
    full-screen Firefox without a panel can show the screen as its window, a UTC time zone, a
    common core count and no voices all at once. The indicator needs the ``Mozilla`` renderer and
    two more of the values."""
    claimed = ctx.claimed_ua()
    if claimed is None:
        return skip(["env.navigator/userAgent"])
    ua, ua_fact = claimed
    if ua.engine != "gecko":
        return ok("not-applicable", {"engine": ua.engine}, ua_fact)
    found: list[str] = []
    checked = 0
    facts: list[Fact | None] = [ua_fact]

    renderer = ctx.fact("render.webgl-params", "renderer")
    if _text(renderer) is None:
        return skip(["render.webgl-params/renderer"], ua_fact)
    checked += 1
    mozilla = renderer.value == "Mozilla"  # type: ignore[union-attr]
    if mozilla:
        found.append("webgl-renderer-mozilla")
        facts.append(renderer)

    sizes = {
        name: ctx.fact("env.screen", name)
        for name in ("width", "height", "availWidth", "availHeight", "innerWidth", "innerHeight")
    }
    numbers = {name: _number(fact) for name, fact in sizes.items()}
    if all(value is not None and value > 0 for value in numbers.values()):
        checked += 1
        if (
            numbers["width"] == numbers["innerWidth"] == numbers["availWidth"]
            and numbers["height"] == numbers["innerHeight"] == numbers["availHeight"]
        ):
            found.append("screen-is-viewport")
            facts.extend(sizes.values())

    zone = ctx.fact("env.intl", "timeZone")
    if _text(zone):
        checked += 1
        if zone.value in _RFP_ZONES:  # type: ignore[union-attr]
            found.append("utc-timezone")
            facts.append(zone)

    cores_fact = ctx.fact("env.hardware", "hardwareConcurrency")
    cores, expected = _number(cores_fact), _rfp_cores(ctx, ua)
    if cores is not None and expected is not None:
        checked += 1
        if cores == expected:
            found.append("standard-core-count")
            facts.append(cores_fact)

    voices = ctx.fact("audio.speech-voices", "voices")
    if voices is not None and isinstance(voices.value, list):
        checked += 1
        if not voices.value:
            found.append("no-speech-voices")
            facts.append(voices)

    if checked < _RFP_MIN_CHECKED:
        return skip(["standardized values to compare"], ua_fact)
    if mozilla and len(found) >= _RFP_MIN_FOUND:
        return hit("rfp-standard-values", {"indicators": found}, *facts)
    return ok("not-standardized", {"indicators": found, "checked": checked}, ua_fact)


# ── Indicators I05 to I07: catalog E3, E4 and E6, derived from signals already collected ────────
@rule(
    "I05",
    "software-hints",
    "Installed fonts name installed software",
    ("software",),
    "info",
    ("render.fonts",),
)
def _i05(ctx: RuleContext) -> Outcome:
    """Catalog E3 (``ext.software-hints``): fonts that only one application installs (Microsoft
    Office, Adobe's applications, Hancom Office). Fonts that more than one product installs (the
    HY fonts come with Hancom Office and with Korean Microsoft Office) name none. It feeds no
    verdict: it describes the device."""
    probe = font_probe(ctx.evidence.raw("render.fonts"))
    probe_sets = ctx.fact("render.fonts", "probeSets")
    if probe is None:
        return skip(["render.fonts/probeSets"])
    hints: list[str] = []
    fonts: list[str] = []
    detected = set(probe.detected)
    for software, names in sorted(ctx.reference.software_fonts.items()):
        found = sorted(name for name in names if name in detected)
        if found:
            hints.append(software)
            fonts.extend(found)
    if hints:
        return hit("software-detected", {"hints": hints, "fonts": sorted(fonts)[:20]}, probe_sets)
    return ok("no-hints", {}, probe_sets)


_VIRTUAL_RENDERER: Final = re.compile(r"virgl|virtio|qemu|hyper-?v|red hat", re.ASCII | re.I)
_REMOTE_RENDERER: Final = re.compile(r"remote display|remotefx|citrix|indirect display", re.I)
_EMULATOR_RENDERER: Final = re.compile(r"android emulator|emulator opengl|goldfish|ranchu", re.I)
_ENVIRONMENT_FINDINGS: Final = ("virtual-machine", "remote-desktop", "emulator")
"""Kinds of environment I06 recognises, in the order of precedence for its finding."""


@rule(
    "I06",
    "vm-rdp-emulator",
    "The graphics stack of a virtual machine, a remote desktop or a phone emulator",
    ("vm", "remote-desktop", "emulator"),
    "info",
    ("render.webgl-params",),
)
def _i06(ctx: RuleContext) -> Outcome:
    """Catalog E4 (``ext.vm-rdp-emulator``) from the WebGL renderer: a virtual GPU (VMware,
    VirtualBox, Parallels, QEMU's virgl or virtio, Hyper-V), a remote-display adapter, or an
    Android emulator's translator. A software renderer alone names none of them: Chrome renders
    in software on real phones whose GPU it blocks. The finding is the first of
    ``virtual-machine``, ``remote-desktop`` and ``emulator`` found; ``kinds`` lists them all."""
    identity = webgl_identity(ctx.evidence.raw("render.webgl-params"))
    renderer = (
        ctx.fact("render.webgl-params", *identity.renderer_path) if identity.renderer_path else None
    )
    text = _text(renderer)
    if text is None:
        return skip(["render.webgl-params/unmaskedRenderer"])
    vendor = gpu_vendor(identity.renderer, identity.vendor, algo=GPU_VENDOR_V2)
    found = {
        "virtual-machine": vendor in {"vmware", "virtualbox", "parallels"}
        or _VIRTUAL_RENDERER.search(text) is not None,
        "remote-desktop": _REMOTE_RENDERER.search(text) is not None,
        "emulator": _EMULATOR_RENDERER.search(text) is not None,
    }
    kinds = [kind for kind in _ENVIRONMENT_FINDINGS if found[kind]]
    details = {"renderer": text, "gpuVendor": vendor}
    if kinds:
        return hit(kinds[0], {**details, "kinds": kinds}, renderer)
    return ok("physical", details, renderer)


# Rules whose contradiction an anti-detect browser leaves, grouped by the layer it fails to keep
# consistent; for R13 and R14 only their findings that contradict the claimed OS. Anti-detect
# browsers rewrite the user agent in JavaScript, in UA-CH and in HTTP together, so a contradiction
# between those (the ``override`` rules) points to a plain user-agent override instead: an
# extension, or DevTools device emulation, which the ua-spoofing rules already report.
_ANTIDETECT_GROUPS: Final = {
    "cross-context": "contexts",
    "css-vs-js": "css",
    "cpu-arch-vs-uach": "hardware",
    "webgl-renderer-vs-ua": "gpu",
    "webgpu-vs-webgl-vendor": "gpu",
    "fonts-vs-os": "fonts",
}
_ANTIDETECT_OVERRIDE: Final = frozenset(
    {
        "sec-ch-ua-vs-js",
        "http-ua-vs-js-ua",
        "ua-vs-uach-brands",
        "vendor-vs-engine",
        "product-sub-vs-engine",
        "oscpu-vs-engine",
        "chromium-apis-vs-engine",
    }
)
# Layers that a user-agent override leaves consistent with the real device: DevTools emulation
# changes the user agent, workers, CSS and hardware hints together, but not fonts or the GPU.
_ANTIDETECT_DEEP: Final = frozenset({"contexts", "css", "hardware"})
_ANTIDETECT_GPU_FINDINGS: Final = frozenset(
    {"apple-gpu-off-apple", "direct3d-off-windows", "metal-off-apple", "gpu-vendor-mismatch"}
)
_ANTIDETECT_MIN_GROUPS: Final = 2


def _antidetect_rules() -> list[Rule]:
    names = {*_ANTIDETECT_GROUPS, *_ANTIDETECT_OVERRIDE}
    return [r for r in (*RULES_V1, *RULES_V2_ADDED) if r.id in names]


@rule(
    "I07",
    "antidetect-signals",
    "Contradictions in two or more layers that an anti-detect browser rewrites",
    ("anti-detect",),
    "info",
    ("env.navigator", "env.uach", "net.http.headers", "render.webgl-params", "render.fonts",
     "engine.context-consistency", "css.media-queries"),
)  # fmt: skip
def _i07(ctx: RuleContext) -> Outcome:
    """Catalog E6 (``ext.antidetect``): anti-detect browsers rewrite the JavaScript surface to
    match a profile, and what they miss shows up as contradictions between layers (execution
    contexts, CSS, hardware measurements, GPU, fonts). The indicator needs two such layers, one of
    them contexts, CSS or hardware, and a high-severity contradiction among them, and no
    contradiction between the user-agent strings themselves (``override``), which a plain
    user-agent override leaves and an anti-detect browser does not."""
    groups: dict[str, list[str]] = {}
    overrides: list[str] = []
    citations: list[Citation] = []
    high = False
    evaluated = 0
    for checked in _antidetect_rules():
        outcome = checked.check(ctx)
        if outcome.status == "skipped":
            continue
        evaluated += 1
        if outcome.status != "hit":
            continue
        if checked.id in _ANTIDETECT_OVERRIDE:
            overrides.append(checked.id)
            continue
        if checked.id in ("webgl-renderer-vs-ua", "webgpu-vs-webgl-vendor") and (
            outcome.finding not in _ANTIDETECT_GPU_FINDINGS
        ):
            continue
        groups.setdefault(_ANTIDETECT_GROUPS[checked.id], []).append(checked.id)
        citations.extend(outcome.evidence)
        high = high or checked.severity == "high"
    if evaluated == 0:
        return skip(["a rule of the anti-detect layers"])
    layers = sorted(groups)
    rules = sorted(rule_id for ids in groups.values() for rule_id in ids)
    details: dict[str, Any] = {"layers": layers, "rules": rules}
    if overrides:
        return ok("user-agent-override", {**details, "overrides": sorted(overrides)})
    if len(layers) >= _ANTIDETECT_MIN_GROUPS and high and _ANTIDETECT_DEEP.intersection(layers):
        return hit("layer-contradictions", details, *citations)
    return ok("consistent-layers", {**details, "evaluated": evaluated})
