# Ports ThumbmarkJS 1.13.0, Copyright (c) 2024 Ilkka, under the MIT License; its text is in
# THIRD_PARTY_LICENSES.md next to this module.
"""ThumbmarkJS 1.13.0 (MIT) ``thumbmark``, reproduced from raw evidence (fidelity A).

The thumbmark is ``hash(stableStringify(components))`` with ThumbmarkJS's MurmurHash3 x86-128,
computed client-side with the default options and no API key: the stabilization presets
``private`` and ``iframe`` (plus ``always``) remove components per detected browser, and the
``permissions`` component is always removed by the ``iframe`` preset. The API-backed
``visitorId`` of the paid service is server-side state and is not reproduced (fidelity D).

Each component mirrors ``src/components/<name>/index.ts`` of ``@thumbmarkjs/thumbmarkjs@1.13.0``.
"""

from __future__ import annotations

import re
import struct
from collections.abc import Iterable, Mapping
from typing import Any, Final

from nunchi_analysis.adapters.base import (
    Component,
    ComponentAdapter,
    Fidelity,
    Requirement,
    Target,
)
from nunchi_analysis.adapters.evidence import (
    MissingInput,
    Reader,
    webgl_image_context,
    webgl_params_context,
)
from nunchi_analysis.adapters.hashing import murmur3_x86_128_le_hex
from nunchi_analysis.adapters.jsvalue import (
    JS_LINE_TERMINATORS,
    JS_REGEX_SPACE,
    UNDEFINED,
    TypedArray,
    as_js_number,
    js_number_to_string,
    js_parse_int,
    js_sort,
    js_string,
    js_truthy,
    json_quote,
)

__all__ = ["ThumbmarkJS", "browser_from_user_agent", "stable_stringify"]

NAV, HW, SCREEN, INTL, PAY = (
    "env.navigator",
    "env.hardware",
    "env.screen",
    "env.intl",
    "env.auth-payment",
)
API, MQ, MATH = "env.api-surface", "css.media-queries", "engine.math"
CANVAS, FONTS, WEBGL, WEBGL_IMAGE = (
    "render.canvas2d", "render.fonts", "render.webgl-params", "render.webgl-image",
)  # fmt: skip
AUDIO_VARIANTS, VOICES, SDP = "audio.offline.variants", "audio.speech-voices", "media.sdp"

FONT_LIST = (
    "Arial", "Arial Black", "Arial Narrow", "Arial Rounded MT", "Arimo", "Archivo", "Barlow",
    "Bebas Neue", "Bitter", "Bookman", "Calibri", "Cabin", "Candara", "Century", "Century Gothic",
    "Comic Sans MS", "Constantia", "Courier", "Courier New", "Crimson Text", "DM Mono", "DM Sans",
    "DM Serif Display", "DM Serif Text", "Dosis", "Droid Sans", "Exo", "Fira Code", "Fira Sans",
    "Franklin Gothic Medium", "Garamond", "Geneva", "Georgia", "Gill Sans", "Helvetica", "Impact",
    "Inconsolata", "Indie Flower", "Inter", "Josefin Sans", "Karla", "Lato", "Lexend",
    "Lucida Bright", "Lucida Console", "Lucida Sans Unicode", "Manrope", "Merriweather",
    "Merriweather Sans", "Montserrat", "Myriad", "Noto Sans", "Nunito", "Nunito Sans", "Open Sans",
    "Optima", "Orbitron", "Oswald", "Pacifico", "Palatino", "Perpetua", "PT Sans", "PT Serif",
    "Poppins", "Prompt", "Public Sans", "Quicksand", "Rajdhani", "Recursive", "Roboto",
    "Roboto Condensed", "Rockwell", "Rubik", "Segoe Print", "Segoe Script", "Segoe UI", "Sora",
    "Source Sans Pro", "Space Mono", "Tahoma", "Taviraj", "Times", "Times New Roman",
    "Titillium Web", "Trebuchet MS", "Ubuntu", "Varela Round", "Verdana", "Work Sans",
)  # fmt: skip
BASE_FONTS = ("monospace", "sans-serif", "serif")
MEDIA_QUERIES = (
    ("prefers-contrast", ("high", "more", "low", "less", "forced", "no-preference")),
    ("any-hover", ("hover", "none")),
    ("any-pointer", ("none", "coarse", "fine")),
    ("pointer", ("none", "coarse", "fine")),
    ("hover", ("hover", "none")),
    ("update", ("fast", "slow")),
    ("inverted-colors", ("inverted", "none")),
    ("prefers-reduced-motion", ("reduce", "no-preference")),
    ("prefers-reduced-transparency", ("reduce", "no-preference")),
    ("scripting", ("none", "initial-only", "enabled")),
    ("forced-colors", ("active", "none")),
)
MATH_KEYS = ("acos", "asin", "cos", "largeCos", "largeSin", "largeTan", "sin", "tan")

# options.ts stabilizationExclusionRules; the defaults apply 'private', 'iframe' and 'always'.
STABILIZATION_RULES: dict[str, tuple[tuple[tuple[str, ...], tuple[str, ...] | None], ...]] = {
    "private": (
        (("canvas",), ("firefox", "safari>=17", "brave")),
        (("audio",), ("samsungbrowser", "safari")),
        (("fonts",), ("firefox",)),
        (
            ("audio.sampleHash", "hardware.deviceMemory", "header.acceptLanguage.q",
             "system.hardwareConcurrency", "plugins"),
            ("brave",),
        ),
        (("tls.extensions",), ("firefox", "chrome", "safari")),
        (("header.acceptLanguage",), ("edge", "chrome")),
    ),
    "iframe": (
        (("system.applePayVersion", "system.cookieEnabled"), ("safari",)),
        (("permissions",), None),
    ),
    "vpn": ((("ip",), None),),
    "always": ((("speech",), ("brave", "firefox")),),
}  # fmt: skip
DEFAULT_STABILIZE = ("private", "iframe")


# ── ThumbmarkJS primitives ──────────────────────────────────────────────────────────────────


def stable_stringify(data: Any) -> str:
    """``stableStringify`` (fast-json-stable-stringify): sorted keys, ``'' + number``.

    A typed array is not an ``Array.isArray`` array, so it is written as the object of its index
    keys, sorted as strings like any other keys. An error object has no form here: its own
    enumerable properties differ by engine (none in V8; ``line`` and ``column`` in JavaScriptCore
    once thrown), so a :class:`~nunchi_analysis.adapters.jsvalue.JsError` raises ``TypeError``.
    """

    def stringify(node: Any) -> str | None:
        if node is UNDEFINED:
            return None
        if node is None:
            return "null"
        if isinstance(node, bool):
            return "true" if node else "false"
        if isinstance(node, str):
            return json_quote(node)
        if isinstance(node, int | float):
            return js_number_to_string(node) if _finite(node) else "null"
        if isinstance(node, TypedArray):
            return stringify({str(index): item for index, item in enumerate(node)})
        if isinstance(node, list | tuple):
            return "[" + ",".join(stringify(item) or "null" for item in node) + "]"
        if isinstance(node, Mapping):
            parts = []
            for key in js_sort(node.keys()):
                value = stringify(node[key])
                if not value:
                    continue
                parts.append(json_quote(key) + ":" + value)
            return "{" + ",".join(parts) + "}"
        raise TypeError(f"cannot stringify {type(node).__name__}")

    return stringify(data) or ""


def _finite(value: float) -> bool:
    return value == value and value not in (float("inf"), float("-inf"))


def thumbmark_hash(text: str) -> str:
    return murmur3_x86_128_le_hex(text)


# JavaScript's \d is ASCII, as under re.ASCII, but its \s is not Python's: it is spelled out
# (JS_REGEX_SPACE).
#
# getBrowser() tries these patterns in order, then three that cost a regular expression quadratic
# time in the text of a user agent the client chose (analysis-rules-verdicts-r13-1). _safari,
# _internet_explorer and the letter run of _ANY_PRODUCT find the same match in linear time.
_PRODUCT_VERSION = r"(?P<version>\d+(?:\.\d+)+)"
_PRODUCTS = tuple(
    re.compile(rf"(?P<name>{name}){separator}{_PRODUCT_VERSION}", re.ASCII)
    for name, separator in (
        ("SamsungBrowser", "/"),
        ("EdgA|EdgiOS|Edg", "/"),
        ("OPR|OPX", "/"),
        ("Opera", f"[{JS_REGEX_SPACE}/]"),
        ("Opera Mini", "/"),
        ("Opera Mobi", "/"),
        ("Vivaldi", "/"),
        ("CriOS", "/"),
        ("FxiOS", "/"),
        ("Chrome|Chromium", "/"),
        ("Firefox|Waterfox|Iceweasel|IceCat", "/"),
    )
)
_SAFARI = re.compile(r"Safari/(?P<version>[\d.]+)", re.ASCII)
_SAFARI_VERSION = re.compile(r"Version/(?P<version>[\d.]+)", re.ASCII)
_IE = re.compile("MSIE|Trident|IEMobile")
_NUMBER = re.compile(r"\d++(?P<parts>(?:\.\d++)*+)", re.ASCII)
_ANY_PRODUCT = re.compile(rf"(?<![A-Za-z])(?P<name>[A-Za-z]++)/{_PRODUCT_VERSION}", re.ASCII)
_LINE_END = re.compile(f"[{JS_LINE_TERMINATORS}]")
_BROWSER_NAMES = {
    "edg": "Edge", "edga": "Edge", "edgios": "Edge", "opr": "Opera", "opx": "Opera",
    "crios": "Chrome", "fxios": "Firefox", "samsung": "SamsungBrowser", "vivaldi": "Vivaldi",
}  # fmt: skip


def browser_from_user_agent(user_agent: str, *, brave: bool = False) -> dict[str, str]:
    """``getBrowser()``: Brave by ``navigator.brave``, otherwise the first matching UA pattern."""
    name, version = _parse_browser(user_agent)
    return {"name": "Brave" if brave else _BROWSER_NAMES.get(name.lower(), name),
            "version": version}  # fmt: skip


def _parse_browser(ua: str) -> tuple[str, str]:
    for pattern in _PRODUCTS:
        if match := pattern.search(ua):
            return match["name"], match["version"]
    found = _safari(ua) or _internet_explorer(ua)
    if found is None and (match := _ANY_PRODUCT.search(ua)):
        found = match["name"], match["version"]
    return found or ("unknown", "unknown")


def _safari(ua: str) -> tuple[str, str] | None:
    r"""``/Version\/([\d.]+).*Safari\/[\d.]+|Safari\/([\d.]+)/``: the first ``Safari/`` with the
    first ``Version/`` before it on its line, if there is one. No ``Safari/`` comes before the
    first, so no earlier line can match."""
    safari = _SAFARI.search(ua)
    if safari is None:
        return None
    line = max(ua.rfind(end, 0, safari.start()) for end in JS_LINE_TERMINATORS) + 1
    version = _SAFARI_VERSION.search(ua, line, safari.start())
    return "Safari", (version or safari)["version"]


def _internet_explorer(ua: str) -> tuple[str, str] | None:
    r"""``/(MSIE|Trident|IEMobile).+?(\d+(\.\d+)+)/``: the first name with such a version later on
    its line, at least one character after it. Where one name finds none, no later name on that
    line does."""
    checked = 0
    for name in _IE.finditer(ua):
        if name.start() < checked:
            continue
        line = _LINE_END.search(ua, name.end())
        checked = line.start() if line else len(ua)
        for number in _NUMBER.finditer(ua, name.end() + 1, checked):
            if number["parts"]:
                return name.group(), number.group()
    return None


# /i without the u flag folds ASCII letters only, as re.IGNORECASE | re.ASCII does; Python's own
# folding would also match the Kelvin sign for k, the long s for s, and dotless or dotted I for i.
_MOBILE = re.compile(
    r"Mobi|Android|iPhone|iPod|IEMobile|Opera Mini|Opera Mobi|webOS|BlackBerry|Windows Phone",
    re.IGNORECASE | re.ASCII,
)
_IPAD = re.compile("iPad", re.IGNORECASE | re.ASCII)


def is_mobile_user_agent(ua: str) -> bool:
    return bool(ua) and _MOBILE.search(ua) is not None and _IPAD.search(ua) is None


def exclusions(
    browser: Mapping[str, str], stabilize: tuple[str, ...] = DEFAULT_STABILIZE
) -> list[str]:
    """``getExcludeList`` for the given stabilization presets (``always`` is implied)."""
    name = browser["name"].lower()
    major = js_parse_int(browser["version"].split(".")[0] or "0", 10)
    excluded: list[str] = []
    for option in dict.fromkeys((*stabilize, "always")):
        for exclude, browsers in STABILIZATION_RULES.get(option, ()):
            if browsers is None or any(_browser_rule(rule, name, major) for rule in browsers):
                excluded.extend(exclude)
    return excluded


def _browser_rule(rule: str, name: str, major: float) -> bool:
    """A ``browsers`` entry: a name, or ``name>=N`` against the major version, which is
    ``parseInt(..., 10)`` and so ``nan`` (never at least ``N``) for a version without digits."""
    match = re.match(r"(.+?)(>=)(\d+)", rule)
    if match:
        return name == match.group(1) and major >= int(match.group(3))
    return name == rule


def is_excluded(path: str, excluded: Iterable[str]) -> bool:
    """Whether stabilization drops the component path (``filterThumbmarkData`` uses
    ``startsWith`` on the dotted path)."""
    return any(path.startswith(prefix) for prefix in excluded)


def filter_components(components: Mapping[str, Any], excluded: list[str]) -> dict[str, Any]:
    """``filterThumbmarkData``: drop excluded leaf paths, then empty objects.

    A path is compared with the starts of paths only, so no more of it is kept than the longest
    of those: a long key of the client's is not copied into the path of every key below it."""
    longest = max(map(len, excluded), default=0)

    def walk(node: Mapping[str, Any], path: str) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for key, value in node.items():
            current = (f"{path}.{key}" if path else key)[:longest]
            if isinstance(value, Mapping):
                filtered = walk(value, current)
                if filtered:
                    out[key] = filtered
            elif not is_excluded(current, excluded):
                out[key] = value
        return out

    return walk(components, "")


def common_pixels_hash(images: list[bytes], width: int, height: int) -> str:
    """``getCommonPixels`` (per-byte majority of three, or the only image) then ``hash``, over
    the RGBA of a ``width`` by ``height`` canvas. A larger blob is no such image."""
    if any(len(image) > width * height * 4 for image in images):
        raise ValueError(f"not the RGBA of a {width} x {height} canvas")
    if len(images) == 1:
        data = images[0]
    elif len(images) == 3:
        a, b, c = images
        data = bytes(
            x if x in (y, z) else (y if y == z else x) for x, y, z in zip(a, b, c, strict=True)
        )
    else:
        raise ValueError("ThumbmarkJS renders one or three images")
    return thumbmark_hash(",".join(map(str, data)))


# ── components ──────────────────────────────────────────────────────────────────────────────


def _browser(r: Reader) -> dict[str, str]:
    if "thumbmark:browser" not in r.cache:
        ua = r.text(NAV, "userAgent")  # parsed after the next read
        brave = bool(r.get(API, "probes", "truthy:navigator.brave"))
        r.cache["thumbmark:browser"] = browser_from_user_agent(ua, brave=brave)
    return r.cache["thumbmark:browser"]


_EXCLUDED = "thumbmark:excluded"


def _kept(r: Reader, path: str) -> bool:
    """Whether stabilization keeps the leaf ``path``; the input of a dropped leaf is not read,
    since the thumbmark does not depend on it."""
    return not is_excluded(path, r.cache.get(_EXCLUDED, ()))


def audio(r: Reader) -> Any:
    if r.skip_reason(AUDIO_VARIANTS) == "unsupported":
        return None
    variant = r.variant(AUDIO_VARIANTS, "thumbmark")
    digest = variant.get("pcmSha256")
    total = 0.0  # dropped by stabilization when not kept (Brave)
    if not _kept(r, "audio.sampleHash"):
        pass
    elif digest is not None:
        pcm = r.blob(AUDIO_VARIANTS, digest, "variants[thumbmark].pcmSha256")
        for sample in struct.unpack(f"<{len(pcm) // 4}f", pcm):
            total += abs(sample)
    else:
        total = float(variant["sumAbs"])
    return {
        "sampleHash": total,
        "maxChannels": variant["destinationMaxChannelCount"],
        "channelCountMode": variant["bufferSourceChannelCountMode"],
    }


def canvas(r: Reader) -> Any:
    if r.skip_reason(CANVAS) == "unsupported":
        return None
    images = [r.variant_blob(CANVAS, "thumbmark", "rgbaSha256", run=i) for i in range(3)]
    return {"commonPixelsHash": common_pixels_hash(images, 280, 20)}


def fonts(r: Reader) -> Any:
    probes = r.get(FONTS, "probeSets", "thumbmark-90")
    if probes is None:
        return None
    defaults = [probes["baseline"][base] for base in BASE_FONTS]
    return {
        font: probes["fonts"][font] for font in FONT_LIST if probes["fonts"][font] not in defaults
    }


def _string_or_empty(value: Any) -> str:
    """``(value || '').toString()``."""
    return js_string(value) if js_truthy(value) else ""


def _videocard(r: Reader) -> Any:
    if webgl_params_context(r) is None or not r.get(WEBGL, "getParameterIsFunction"):
        return "undefined"
    vendor = _string_or_empty(r.get(WEBGL, "vendor"))
    renderer = _string_or_empty(r.get(WEBGL, "renderer"))
    result: dict[str, Any] = {
        "vendor": vendor,
        "renderer": renderer,
        "version": _string_or_empty(r.get(WEBGL, "version")),
        "shadingLanguageVersion": _string_or_empty(r.get(WEBGL, "shadingLanguageVersion")),
    }
    if not renderer or not vendor:
        status = r.get(WEBGL, "debugRendererInfo")
        if status == "skipped":
            raise MissingInput([r.missing(WEBGL, "field-missing", "unmaskedVendor")])
        if status == "available":
            vendor_unmasked = _string_or_empty(r.get(WEBGL, "unmaskedVendor"))
            renderer_unmasked = _string_or_empty(r.get(WEBGL, "unmaskedRenderer"))
            if vendor_unmasked:
                result["vendorUnmasked"] = vendor_unmasked
            if renderer_unmasked:
                result["rendererUnmasked"] = renderer_unmasked
    return result


def hardware(r: Reader) -> Any:
    if _kept(r, "hardware.deviceMemory"):
        memory, heap_limit = r.fields(HW, "deviceMemory", "jsHeapSizeLimit")
    else:  # dropped by stabilization (Brave)
        memory, (heap_limit,) = None, r.fields(HW, "jsHeapSizeLimit")
    device_memory = 0 if memory is None else memory
    return {
        "videocard": _videocard(r),
        "architecture": r.get(MATH, "nanSignByte"),
        "deviceMemory": js_string(device_memory) or "undefined",
        "jsHeapSizeLimit": heap_limit if js_truthy(heap_limit) else 0,
    }


def locales(r: Reader) -> Any:
    language = r.get(NAV, "language")
    zone = r.get(INTL, "timeZone")
    return {
        "languages": language,
        "timezone": UNDEFINED if zone is None else zone,
    }


def math(r: Reader) -> Any:
    return {key: r.get(MATH, "results", f"thumbmark.{key}") for key in MATH_KEYS}


TIMEOUT_INSTANCE: Final = {"timeout": "true"}
"""ThumbmarkJS ``timeoutInstance``: the value of a component that times out or throws, since
``raceAllPerformance`` catches the rejection and keeps the component."""


def plugins(r: Reader) -> Any:
    raw = r.get(NAV, "plugins") or []
    if any(plugin is None for plugin in raw):
        # [plugin.name, ...] throws on the falsy entry the W9 contract writes as null.
        return dict(TIMEOUT_INSTANCE)
    names = []
    for plugin in raw:
        parts = (plugin.get("name"), plugin.get("filename"), plugin.get("description"))
        names.append("|".join("" if p is None else js_string(p) for p in parts))
    return {"plugins": names}


def screen(r: Reader) -> Any:
    touch = r.get(HW, "maxTouchPoints")
    points = UNDEFINED if touch is None else touch
    has_touch = points is not UNDEFINED and as_js_number(points) > 0
    result: dict[str, Any] = {
        "is_touchscreen": has_touch,
        "maxTouchPoints": points,
        "colorDepth": r.get(SCREEN, "colorDepth"),
        "mediaMatches": [
            f"{feature}: {value}"
            for feature, values in MEDIA_QUERIES
            for value in values
            if r.get(MQ, "matches", f"({feature}: {value})")
        ],
    }
    if is_mobile_user_agent(r.get(NAV, "userAgent")) and has_touch:
        width, height = r.fields(SCREEN, "width", "height")
        result["resolution"] = f"{js_string(max(width, height))}x{js_string(min(width, height))}"
    return result


def system(r: Reader) -> Any:
    platform, product_sub, product, user_agent = r.fields(
        NAV, "platform", "productSub", "product", "userAgent"
    )
    # Leaves that stabilization drops (Safari: applePayVersion, cookieEnabled; Brave:
    # hardwareConcurrency) are not read, so a gap in their inputs does not hide the value.
    cookie_enabled = r.get(NAV, "cookieEnabled") if _kept(r, "system.cookieEnabled") else None
    concurrency = (
        r.get(HW, "hardwareConcurrency") if _kept(r, "system.hardwareConcurrency") else None
    )
    version = (
        r.get(PAY, "applePay").get("supportsVersionMax")
        if _kept(r, "system.applePayVersion")
        else None
    )
    browser = _browser(r)
    return {
        "platform": platform,
        "productSub": product_sub,
        "product": product,
        "useragent": user_agent,
        "hardwareConcurrency": UNDEFINED if concurrency is None else concurrency,
        "browser": {"name": browser["name"], "version": browser["version"]},
        "mobile": is_mobile_user_agent(user_agent),
        "applePayVersion": 0 if version is None else version,
        "cookieEnabled": cookie_enabled,
    }


def webgl(r: Reader) -> Any:
    # getWebGL returns this when getContext('webgl') gives no context, which the SDK records as
    # contextType null, or skips as unsupported when the browser lacks the interface.
    if r.skip_reason(WEBGL_IMAGE) == "unsupported" or webgl_image_context(r) is None:
        return {"webgl": "unsupported"}
    runs = 3 if _browser(r)["name"] == "SamsungBrowser" else 1
    images = [r.variant_blob(WEBGL_IMAGE, "thumbmark", "rgbaSha256", run=i) for i in range(runs)]
    return {"commonPixelsHash": common_pixels_hash(images, 200, 100)}


_REGEX_SYNTAX: Final = frozenset("\\^$.*+?()[]{}|")
"""Characters with a meaning in a regular expression, JavaScript's and Python's alike."""

_CODEC_ATTRIBUTE: Final = re.compile("(rtpmap|fmtp|rtcp-fb):")


def webrtc(r: Reader) -> Any:
    """``getWebRTC`` on the recorded offer. Its regular expressions are JavaScript's: the extension
    and descriptor lists end at CR or LF only (``[^\\n\\r]``), a codec line at any LineTerminator
    (``.``), and the port and protocol fields at JavaScript whitespace (``[^\\s]``).

    The library searches the whole offer once per descriptor. Here one pass collects the codec
    attributes by descriptor, so an offer costs time in its length. That needs what every browser
    writes: one attribute on a line, and each descriptor once in a media line. Anything else is
    ``malformed``."""
    if r.skip_reason(SDP) == "unsupported":
        return {"supported": False, "error": "WebRTC not supported"}
    offers = r.get(SDP, "offers")
    sdp = next((o["sdp"] for o in offers if o.get("name") == "datachannel-av"), None)
    if sdp is None:
        raise MissingInput([r.missing(SDP, "variant-missing", "offers[datachannel-av]")])
    found = re.findall(r"extmap:[0-9]+ [^\n\r]+", sdp)
    extensions = js_sort(dict.fromkeys(re.sub(r"extmap:[0-9]+ ", "", x, count=1) for x in found))

    def malformed() -> MissingInput:
        return MissingInput([r.missing(SDP, "malformed", "offers[datachannel-av].sdp")])

    attributes: dict[str, list[tuple[str, str]]] = {}
    for line in re.split("[\n\r]", sdp):
        attribute = _CODEC_ATTRIBUTE.search(line)
        if attribute is None:
            continue
        if _CODEC_ATTRIBUTE.search(line, attribute.end()):
            raise malformed()
        code, _, rest = line[attribute.end() :].partition(" ")
        if data := _LINE_END.split(rest, maxsplit=1)[0]:
            attributes.setdefault(code, []).append((attribute.group(1), data))

    def descriptors(media: str) -> list[str]:
        field = f"[^{JS_REGEX_SPACE}]+"
        match = re.search(rf"m={media} {field} {field} ([^\n\r]+)", sdp)
        return match.group(1).split(" ") if match else []

    def descriptions(media: str, codes: list[str]) -> list[dict[str, Any]]:
        out = []
        if len(set(codes)) < len(codes):
            raise malformed()
        for code in codes:
            if not _REGEX_SYNTAX.isdisjoint(code):
                # The library runs new RegExp(`(rtpmap|fmtp|rtcp-fb):${descriptor} (.+)`, "g"), so
                # such a descriptor is a pattern: matched by JavaScript's rules, or thrown as a
                # SyntaxError whose engine-specific message ends up in the result. Neither is
                # reproduced.
                raise malformed()
            if code not in attributes:
                continue
            description: dict[str, Any] = {}
            for kind, data in attributes[code]:
                parts = data.split("/")
                if kind == "rtpmap":
                    description["mimeType"] = f"{media}/{parts[0]}"
                    description["clockRate"] = (
                        as_js_number(parts[1]) if len(parts) > 1 else float("nan")
                    )
                    if media == "audio":
                        channels = as_js_number(parts[2]) if len(parts) > 2 else float("nan")
                        description["channels"] = channels if js_truthy(channels) else 1
                elif kind == "rtcp-fb":
                    description.setdefault("feedbackSupport", []).append(data)
                else:
                    description["sdpFmtpLine"] = data
            out.append(description)
        return out

    audio_codecs = descriptions("audio", descriptors("audio"))
    video_codecs = descriptions("video", descriptors("video"))
    details = {
        "supported": True,
        "audio": {
            "count": len(audio_codecs),
            "hash": thumbmark_hash(stable_stringify(audio_codecs)),
        },
        "video": {
            "count": len(video_codecs),
            "hash": thumbmark_hash(stable_stringify(video_codecs)),
        },
        "extensionsHash": thumbmark_hash(stable_stringify(extensions)),
        # A constant in the library too: 1.13.0 closes the connection without gathering ICE
        # candidates and hard-codes "host" (src/components/webrtc/index.ts, "With iceServers:[]
        # only host candidates are generated ... hard-code the known value").
        "candidateType": "host",
    }
    return {"details": details, "hash": thumbmark_hash(stable_stringify(details))}


def speech(r: Reader) -> Any:
    if r.skip_reason(VOICES) == "unsupported":
        return {"supported": False, "error": "Speech Synthesis API not supported"}
    voices = r.get(VOICES, "voices")

    def escape(value: Any) -> str:
        return (value or "").replace("\\", "\\\\").replace(",", "\\,")

    signatures = js_sort(
        ",".join(
            (
                escape(v.get("voiceURI")),
                escape(v.get("name")),
                escape(v.get("lang")),
                "1" if v.get("localService") else "0",
                "1" if v.get("default") else "0",
            )
        )
        for v in voices
    )
    details = {
        "voiceCount": len(voices),
        "voicesHash": thumbmark_hash(stable_stringify(signatures)),
    }
    return {"details": details, "hash": thumbmark_hash(stable_stringify(details))}


# ── adapter ─────────────────────────────────────────────────────────────────────────────────

_BROWSER_REQ = (
    Requirement(NAV, ("userAgent",)),
    Requirement(API, ("probes.truthy:navigator.brave",)),
)

_COMPONENTS = (
    Component("audio", (Requirement(AUDIO_VARIANTS, ("variants[thumbmark]",)),), audio),
    Component("canvas", (Requirement(CANVAS, ("variants[thumbmark]",)),), canvas),
    Component("fonts", (Requirement(FONTS, ("probeSets.thumbmark-90",)),), fonts),
    Component("hardware", (
        Requirement(HW, ("deviceMemory", "jsHeapSizeLimit")),
        Requirement(MATH, ("nanSignByte",)),
        Requirement(WEBGL, ("contextType", "getParameterIsFunction", "vendor", "renderer",
                            "version", "shadingLanguageVersion", "debugRendererInfo",
                            "unmaskedVendor", "unmaskedRenderer")),
    ), hardware),
    Component("locales", (Requirement(NAV, ("language",)), Requirement(INTL, ("timeZone",))),
              locales),
    Component("math", (Requirement(MATH, tuple(f"results.thumbmark.{k}" for k in MATH_KEYS)),),
              math),
    Component("plugins", (Requirement(NAV, ("plugins",)),), plugins),
    Component("screen", (
        Requirement(HW, ("maxTouchPoints",)),
        Requirement(SCREEN, ("colorDepth", "width", "height")),
        Requirement(MQ, ("matches",)),
        Requirement(NAV, ("userAgent",)),
    ), screen),
    Component("system", (
        Requirement(NAV, ("platform", "productSub", "product", "userAgent", "cookieEnabled")),
        Requirement(HW, ("hardwareConcurrency",)),
        Requirement(PAY, ("applePay.supportsVersionMax",)),
        *_BROWSER_REQ,
    ), system),
    Component("webgl", (Requirement(WEBGL_IMAGE, ("contextType", "variants[thumbmark]")),
                        *_BROWSER_REQ), webgl),
    Component("webrtc", (Requirement(SDP, ("offers[datachannel-av]",)),), webrtc),
    Component("speech", (Requirement(VOICES, ("voices",)),), speech),
)  # fmt: skip


class ThumbmarkJS(ComponentAdapter):
    """ThumbmarkJS ``thumbmark`` (client-side hash, default options), version 1.13.0."""

    id = "thumbmarkjs-v1"
    target = Target(
        service="ThumbmarkJS",
        version="1.13.0",
        license="MIT",
        source="npm:@thumbmarkjs/thumbmarkjs@1.13.0",
        homepage="https://github.com/thumbmarkjs/thumbmarkjs",
    )
    fidelity = Fidelity.EXACT
    components = _COMPONENTS
    notes = (
        "Client-side thumbmark with default options (stabilize: private, iframe); the paid API's "
        "visitorId is server-side state and is not reproduced (fidelity D).",
    )

    def skipped_components(self, reader: Reader) -> frozenset[str]:
        """Components stabilization drops whole for this browser, decided before they run; the
        leaves it drops are remembered so that components do not read their inputs."""
        excluded = tuple(exclusions(_browser(reader)))
        reader.cache[_EXCLUDED] = excluded
        return frozenset(c.name for c in self.components if is_excluded(c.name, excluded))

    def postprocess(self, values: dict[str, Any], reader: Reader) -> dict[str, Any]:
        present = {k: v for k, v in values.items() if v is not None}
        reader.component = "stabilization"
        return filter_components(present, exclusions(_browser(reader)))

    def combine(self, components: Mapping[str, Any]) -> str:
        return thumbmark_hash(stable_stringify(components))

    def check(self, value: Any) -> None:
        stable_stringify(value)
