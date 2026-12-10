# Ports FingerprintJS 5.3.0, Copyright (c) 2025 FingerprintJS, Inc, under the MIT License; its
# text is in THIRD_PARTY_LICENSES.md next to this module.
"""FingerprintJS 5.3.0 (MIT) visitor identifier, reproduced from raw evidence (fidelity A).

FingerprintJS hashes 42 entropy components. Each component below mirrors the library source of
the same name (``dist/fp.esm.js`` of ``@fingerprintjs/fingerprintjs@5.3.0``) and reads the raw
fields the SDK records for it. The visitor identifier is
``x64hash128(componentsToCanonicalString(components))``: components sorted by key, each written
as ``key:JSON.stringify(value)`` (or ``key:error``), joined by ``|``.

Only FingerprintJS v5 (MIT) is referenced; v4 (BSL 1.1) code was not consulted.
"""

from __future__ import annotations

import base64
import json
import math
import re
from collections import Counter
from collections.abc import Mapping
from functools import cache
from importlib import resources
from typing import Any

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
    failed_reason,
    pcm_samples,
    png_data_url,
    webgl_params_context,
)
from nunchi_analysis.adapters.fpjs_engine import REQUIREMENTS as ENGINE
from nunchi_analysis.adapters.fpjs_engine import Engine
from nunchi_analysis.adapters.hashing import murmur3_x64_128_hex
from nunchi_analysis.adapters.jsvalue import (
    JS_LINE_TERMINATORS,
    UNDEFINED,
    JsError,
    js_math_round,
    js_parse_float,
    js_parse_int,
    js_sort,
    js_string,
    js_truthy,
    json_stringify,
    plain_number,
    replace_nan,
)

__all__ = ["FingerprintJS", "canonical_string"]

NAV, UACH, HW, SCREEN, INTL = (
    "env.navigator", "env.uach", "env.hardware", "env.screen", "env.intl",
)  # fmt: skip
STORAGE, API, PRIVACY, PAY, MQ = (
    "env.storage", "env.api-surface", "env.privacy-traces", "env.auth-payment", "css.media-queries",
)  # fmt: skip
CANVAS, FONTS, WEBGL, MATH, ADBLOCK = (
    "render.canvas2d", "render.fonts", "render.webgl-params", "engine.math", "ext.adblock",
)  # fmt: skip
AUDIO, AUDIO_LIVE = "audio.offline.compressor", "audio.live.props"

FONT_LIST = (
    "sans-serif-thin", "ARNO PRO", "Agency FB", "Arabic Typesetting", "Arial Unicode MS",
    "AvantGarde Bk BT", "BankGothic Md BT", "Batang", "Bitstream Vera Sans Mono", "Calibri",
    "Century", "Century Gothic", "Clarendon", "EUROSTILE", "Franklin Gothic", "Futura Bk BT",
    "Futura Md BT", "GOTHAM", "Gill Sans", "HELV", "Haettenschweiler", "Helvetica Neue",
    "Humanst521 BT", "Leelawadee", "Letter Gothic", "Levenim MT", "Lucida Bright", "Lucida Sans",
    "Menlo", "MS Mincho", "MS Outlook", "MS Reference Specialty", "MS UI Gothic", "MT Extra",
    "MYRIAD PRO", "Marlett", "Meiryo UI", "Microsoft Uighur", "Minion Pro", "Monotype Corsiva",
    "PMingLiU", "Pristina", "SCRIPTINA", "Segoe UI Light", "Serifa", "SimHei", "Small Fonts",
    "Staccato222 BT", "TRAJAN PRO", "Univers CE 55 Medium", "Vrinda", "ZWAdobeF",
)  # fmt: skip
BASE_FONTS = ("monospace", "sans-serif", "serif")
PRESETS = ("default", "apple", "serif", "sans", "mono", "min", "system")
VENDOR_FLAVORS = (
    "chrome", "safari", "__crWeb", "__gCrWeb", "yandex", "__yb", "__ybro", "__firefox__",
    "__edgeTrackingPreventionStatistics", "webkit", "oprt", "samsungAr", "ucweb", "UCShellJava",
    "puffinDevice",
)  # fmt: skip
MATH_KEYS = (
    "acos", "acosh", "acoshPf", "asin", "asinh", "asinhPf", "atanh", "atanhPf", "atan", "sin",
    "sinh", "sinhPf", "cos", "cosh", "coshPf", "tan", "tanh", "tanhPf", "exp", "expm1", "expm1Pf",
    "log1p", "log1pPf", "powPI",
)  # fmt: skip
VALID_CONTEXT_PARAMETERS = frozenset({
    10752, 2849, 2884, 2885, 2886, 2928, 2929, 2930, 2931, 2932, 2960, 2961, 2962, 2963, 2964,
    2965, 2966, 2967, 2968, 2978, 3024, 3042, 3088, 3089, 3106, 3107, 32773, 32777, 32823, 32824,
    32936, 32937, 32938, 32939, 32968, 32969, 32970, 32971, 3317, 33170, 3333, 3379, 3386, 33901,
    33902, 34016, 34024, 34076, 3408, 3410, 3411, 3412, 3413, 3414, 3415, 34467, 34816, 34817,
    34818, 34819, 34877, 34921, 34930, 35660, 35661, 35724, 35738, 35739, 36003, 36004, 36005,
    36347, 36348, 36349, 37440, 37441, 37443, 7936, 7937, 7938,
})  # fmt: skip
VALID_EXTENSION_PARAMETERS = frozenset(
    {34047, 35723, 36063, 34852, 34853, 34854, 34229, 36392, 36795, 38449}
)
CONSTANT_NAMES_MAX = 4
"""The most names one parameter may have. WebGL gives at most two to one (``BLEND_EQUATION`` and
``BLEND_EQUATION_RGB``), and every name repeats the parameter's value."""
SHADER_TYPES = ("FRAGMENT_SHADER", "VERTEX_SHADER")
PRECISION_TYPES = ("LOW_FLOAT", "MEDIUM_FLOAT", "HIGH_FLOAT", "LOW_INT", "MEDIUM_INT", "HIGH_INT")


def _engine(r: Reader) -> Engine:
    return Engine(r)


def _matches(r: Reader, query: str) -> bool:
    return bool(r.get(MQ, "matches", query))


def _tri_state(r: Reader, feature: str, on: str, off: str) -> Any:
    if _matches(r, f"({feature}: {on})"):
        return True
    if _matches(r, f"({feature}: {off})"):
        return False
    return UNDEFINED


def _undefined_if_null(value: Any) -> Any:
    return UNDEFINED if value is None else value


def _api_state(r: Reader, name: str) -> str:
    """The recorded state of ``window.<name>``: ``"present"``, ``"absent"`` or the name of the error
    the property access threw (W9-contract §2 env.storage). Any other value is ``malformed``, not
    an error object made from its text."""
    state = r.get(STORAGE, "apis", name)
    if not isinstance(state, str):
        raise MissingInput([r.missing(STORAGE, "malformed", f"apis.{name}")])
    return state


def _api_present(r: Reader, name: str) -> bool:
    """``try { return !!window.x } catch { return true }`` from a recorded API state."""
    return _api_state(r, name) != "absent"


# The library's regular expressions have no u flag: \b and /i see ASCII letters only, as under
# re.ASCII (Python would also fold dotless i or the long s onto ASCII letters), and . stops at
# every LineTerminator (Python's stops at LF only).
_GREASE_BRAND = re.compile("not", re.IGNORECASE | re.ASCII)
_FROM = re.compile(r"\bfrom\b", re.IGNORECASE | re.ASCII)
_INSECURE = re.compile(r"\binsecure\b", re.IGNORECASE | re.ASCII)


def _from_insecure(message: str) -> bool:
    r"""``/\bfrom\b.*\binsecure\b/i.test(message)``. Each line is searched once, where one regular
    expression would search the rest of it again from every ``from`` the client wrote."""
    for line in re.split(f"[{JS_LINE_TERMINATORS}]", message):
        start = _FROM.search(line)
        if start and _INSECURE.search(line, start.end()):
            return True
    return False


# ── components ──────────────────────────────────────────────────────────────────────────────


def user_agent_data(r: Reader) -> Any:
    brands = r.get(UACH, "brands")
    if brands is None:
        return UNDEFINED
    names = [b["brand"] for b in brands if not _GREASE_BRAND.search(b["brand"])]
    result: dict[str, Any] = {
        "brands": [n for n in names if n != "Chromium"] if len(names) > 1 else names,
        "mobile": r.get(UACH, "mobile"),
        "platform": r.get(UACH, "platform"),
    }
    high_entropy, error = r.fields(UACH, "highEntropy", "highEntropyError")
    if error is not None:
        if error.get("name") == "NotAllowedError":
            result["highEntropyStatus"] = "not_allowed"
        else:
            return JsError(error.get("name", "Error"), error.get("message", ""))
    elif high_entropy is not None:
        for key in ("architecture", "bitness", "model", "platformVersion"):
            result[key] = high_entropy.get(key, UNDEFINED)
    return result


def fonts(r: Reader) -> Any:
    probes = r.get(FONTS, "probeSets", "fpjs-52")
    baseline = probes["baseline"]
    available = []
    for font in FONT_LIST:
        sizes = probes["fonts"][font]
        if any(tuple(sizes[i]) != tuple(baseline[base]) for i, base in enumerate(BASE_FONTS)):
            available.append(font)
    return available


@cache
def _filters() -> dict[str, list[str]]:
    text = (
        resources.files(__package__)
        .joinpath("data/fingerprintjs_5_3_0_filters.json")
        .read_text(encoding="utf-8")
    )
    raw = json.loads(text)["filters"]
    return {
        name: [
            s if isinstance(s, str) else base64.b64decode(s["b64"]).decode("latin-1")
            for s in selectors
        ]
        for name, selectors in raw.items()
    }


def dom_blockers(r: Reader) -> Any:
    engine = _engine(r)
    if not (engine.is_webkit() or engine.is_android()):
        return UNDEFINED
    blocked = set(r.get(ADBLOCK, "blockedSelectors"))
    active = [
        name
        for name, selectors in _filters().items()
        if sum(1 for s in selectors if s in blocked) > len(selectors) * 0.6
    ]
    return js_sort(active)


def font_preferences(r: Reader) -> Any:
    # The engine checks read other signals, so they run before the preferences are read: a
    # preference value of another shape then fails the steps below, where it is blamed on
    # preferences.fpjs, the field read last.
    engine = _engine(r)
    power = None
    if engine.is_chromium() and engine.is_chromium_128_or_newer():
        power = math.pow(10, 0 if engine.is_android() else 3)
    prefs = r.get(FONTS, "preferences", "fpjs")
    pixel_ratio = plain_number(prefs["devicePixelRatio"])
    sizes = {}
    for key in PRESETS:
        width = plain_number(prefs["widths"][key])
        if power is not None:
            sizes[key] = math.floor(width * pixel_ratio * power) / power
        else:
            sizes[key] = width
    return sizes


def audio(r: Reader) -> Any:
    engine = _engine(r)
    if (engine.is_safari_17_or_newer()) or (
        engine.is_chromium() and engine.is_samsung_internet() and engine.is_chromium_122_or_newer()
    ):
        return -4
    if r.skip_reason(AUDIO) == "unsupported":
        return -2
    if (
        engine.is_webkit()
        and not engine.is_desktop_webkit()
        and not engine.is_webkit_606_or_newer()
    ):
        return -1
    digest = r.get(AUDIO, "pcmSha256", default=None)
    if digest is None:
        return float(plain_number(r.get(AUDIO, "sumAbs")))
    return sum_abs(r.blob(AUDIO, digest, "pcmSha256"), start=4500)


def screen_frame(r: Reader) -> Any:
    engine = _engine(r)
    if engine.is_safari_17_or_newer() or engine.is_firefox_143_or_newer():
        return UNDEFINED
    width, height, avail_width, avail_height, avail_left, avail_top = r.fields(
        SCREEN, "width", "height", "availWidth", "availHeight", "availLeft", "availTop"
    )
    f = js_parse_float
    frame = [
        replace_nan(f(avail_top), None),
        replace_nan(f(width) - f(avail_width) - replace_nan(f(avail_left), 0), None),
        replace_nan(f(height) - f(avail_height) - replace_nan(f(avail_top), 0), None),
        replace_nan(f(avail_left), None),
    ]
    return [None if side is None else js_math_round(side / 10) * 10 for side in frame]


_NO_2D_CONTEXT = "2d context is not available"
"""The error W2's ``fpjsCanvas`` records when it gets no canvas or no 2D context, before the winding
test, so with ``winding`` still null."""


def canvas(r: Reader) -> Any:
    unsupported = {"winding": False, "geometry": "unsupported", "text": "unsupported"}
    if r.skip_reason(CANVAS) == "unsupported":
        return unsupported
    engine = _engine(r)
    text_variant = r.variant(CANVAS, "fpjs-text")
    # adapters-r4-2: a text variant that threw keeps its error, reencodeStable null and winding as
    # far as it got, so the error decides before those are read. Without a 2D context
    # FingerprintJS's isSupported is false; any other error is the browser failing.
    error, winding = text_variant.get("error"), text_variant["winding"]
    if error is not None:
        if not isinstance(error, Mapping) or not isinstance(error.get("name"), str):
            raise MissingInput([r.missing(CANVAS, "malformed", "variants[fpjs-text].error")])
        if error.get("message") == _NO_2D_CONTEXT and winding is None:
            return unsupported
    # Safari 17+ and Firefox 120+ draw no image in FingerprintJS: winding alone decides there.
    if (engine.is_safari_17_or_newer() or engine.is_firefox_120_or_newer()) and (
        error is None or winding is not None
    ):
        return {"winding": winding, "geometry": "skipped", "text": "skipped"}
    if error is not None:
        raise MissingInput([r.missing(CANVAS, failed_reason(error["name"]), "variants[fpjs-text]")])
    if not text_variant["reencodeStable"]:
        return {"winding": winding, "geometry": "unstable", "text": "unstable"}
    return {
        "winding": winding,
        "geometry": png_data_url(r.variant_blob(CANVAS, "fpjs-geometry", "pngSha256")),
        "text": png_data_url(r.variant_blob(CANVAS, "fpjs-text", "pngSha256")),
    }


def sum_abs(pcm: bytes, start: int = 0) -> float:
    """``hash += Math.abs(signal[i])`` over float32 little-endian samples, in order."""
    total = 0.0
    for sample in pcm_samples(pcm)[start:]:
        total += abs(sample)
    return total


def os_cpu(r: Reader) -> Any:
    return r.get(NAV, "oscpu")


def languages(r: Reader) -> Any:
    engine = _engine(r)
    nav = r.fields(NAV, "language", "userLanguage", "browserLanguage", "systemLanguage")
    chosen = next((v for v in nav if js_truthy(v)), nav[-1])
    result: list[Any] = []
    if chosen is not UNDEFINED:  # a real null is pushed
        result.append([chosen])
    langs = r.get(NAV, "languages")
    if isinstance(langs, list):
        if not (engine.is_chromium() and engine.is_chromium_86_or_newer()):
            result.append(langs)
    elif isinstance(langs, str) and langs:
        result.append(langs.split(","))
    return result


def color_depth(r: Reader) -> Any:
    return r.get(SCREEN, "colorDepth")


def device_memory(r: Reader) -> Any:
    return replace_nan(js_parse_float(_undefined_if_null(r.get(HW, "deviceMemory"))), UNDEFINED)


def screen_resolution(r: Reader) -> Any:
    if _engine(r).is_safari_17_or_newer():
        return UNDEFINED
    width, height = r.fields(SCREEN, "width", "height")
    dimensions = [replace_nan(js_parse_int(width), None), replace_nan(js_parse_int(height), None)]
    return list(reversed(js_sort(dimensions)))


def hardware_concurrency(r: Reader) -> Any:
    value = replace_nan(
        js_parse_int(_undefined_if_null(r.get(HW, "hardwareConcurrency"))), UNDEFINED
    )
    if value is not UNDEFINED and _engine(r).is_firefox_143_or_newer():
        return 8 if value >= 8 else 4
    return value


def timezone(r: Reader) -> Any:
    has_dtf, zone = r.fields(INTL, "dateTimeFormat", "timeZone")
    if has_dtf and js_truthy(zone):
        return zone
    january, july = r.fields(INTL, "timezoneOffsetJanuary", "timezoneOffsetJuly")
    offset = -max(js_parse_float(january), js_parse_float(july))
    return f"UTC{'+' if offset >= 0 else ''}{js_string(offset)}"


def session_storage(r: Reader) -> Any:
    return _api_present(r, "sessionStorage")


def local_storage(r: Reader) -> Any:
    return _api_present(r, "localStorage")


def indexed_db(r: Reader) -> Any:
    engine = _engine(r)
    if engine.is_trident() or engine.is_edge_html():
        return UNDEFINED
    return _api_present(r, "indexedDB")


def open_database(r: Reader) -> Any:
    state = _api_state(r, "openDatabase")
    if state not in ("present", "absent"):
        return JsError(state)
    return state == "present"


def cpu_class(r: Reader) -> Any:
    return r.get(NAV, "cpuClass")


def platform(r: Reader) -> Any:
    value = r.get(NAV, "platform")
    if value == "MacIntel":
        engine = _engine(r)
        if engine.is_webkit() and not engine.is_desktop_webkit():
            return "iPad" if engine.is_ipad() else "iPhone"
    return value


def plugins(r: Reader) -> Any:
    raw = r.get(NAV, "plugins")
    if raw is None:
        return UNDEFINED
    return [
        {
            "name": plugin["name"],
            "description": plugin["description"],
            "mimeTypes": [
                {"type": mime["type"], "suffixes": mime["suffixes"]} for mime in plugin["mimeTypes"]
            ],
        }
        for plugin in raw
        if plugin
    ]


def touch_support(r: Reader) -> Any:
    max_touch, ms_max_touch = r.fields(HW, "maxTouchPoints", "msMaxTouchPoints")
    if max_touch is not None:
        points: Any = js_parse_int(max_touch)
    elif ms_max_touch is not None:
        points = ms_max_touch
    else:
        points = 0
    return {
        "maxTouchPoints": points,
        "touchEvent": bool(r.get(API, "probes", "call:document.createEvent(TouchEvent)")),
        "touchStart": bool(r.get(API, "probes", "in:window.ontouchstart")),
    }


def vendor(r: Reader) -> Any:
    return r.get(NAV, "vendor") or ""


def vendor_flavors(r: Reader) -> Any:
    flavors = [key for key in VENDOR_FLAVORS if r.get(API, "probes", f"obj:window.{key}")]
    return js_sort(flavors)


def cookies_enabled(r: Reader) -> Any:
    return bool(r.get(PRIVACY, "cookieWriteTest"))


def color_gamut(r: Reader) -> Any:
    for gamut in ("rec2020", "p3", "srgb"):
        if _matches(r, f"(color-gamut: {gamut})"):
            return gamut
    return UNDEFINED


def inverted_colors(r: Reader) -> Any:
    return _tri_state(r, "inverted-colors", "inverted", "none")


def forced_colors(r: Reader) -> Any:
    return _tri_state(r, "forced-colors", "active", "none")


def monochrome(r: Reader) -> Any:
    depth = r.get(MQ, "monochrome")
    if depth is None:
        return UNDEFINED
    if plain_number(depth) > 100:
        return JsError("Error", "Too high value")
    return depth


def contrast(r: Reader) -> Any:
    if _matches(r, "(prefers-contrast: no-preference)"):
        return 0
    if _matches(r, "(prefers-contrast: high)") or _matches(r, "(prefers-contrast: more)"):
        return 1
    if _matches(r, "(prefers-contrast: low)") or _matches(r, "(prefers-contrast: less)"):
        return -1
    if _matches(r, "(prefers-contrast: forced)"):
        return 10
    return UNDEFINED


def reduced_motion(r: Reader) -> Any:
    return _tri_state(r, "prefers-reduced-motion", "reduce", "no-preference")


def reduced_transparency(r: Reader) -> Any:
    return _tri_state(r, "prefers-reduced-transparency", "reduce", "no-preference")


def hdr(r: Reader) -> Any:
    return _tri_state(r, "dynamic-range", "high", "standard")


def math_values(r: Reader) -> Any:
    return {key: r.get(MATH, "results", f"fpjs.{key}") for key in MATH_KEYS}


def pdf_viewer_enabled(r: Reader) -> Any:
    return _undefined_if_null(r.get(NAV, "pdfViewerEnabled"))


def architecture(r: Reader) -> Any:
    return r.get(MATH, "nanSignByte")


def apple_pay(r: Reader) -> Any:
    pay = r.get(PAY, "applePay")
    if not pay["canMakePaymentsIsFunction"]:
        return -1
    if r.get(PRIVACY, "crossOriginAncestor"):
        return -3
    error = pay.get("canMakePaymentsError")
    if error:
        if error["name"] == "InvalidAccessError" and _from_insecure(error["message"]):
            return -2
        return JsError(error["name"], error["message"])
    if pay.get("canMakePayments") is None:
        raise MissingInput([r.missing(PAY, "field-missing", "applePay.canMakePayments")])
    return 1 if pay["canMakePayments"] else 0


def private_click_measurement(r: Reader) -> Any:
    source_id = r.get(PRIVACY, "attributionSourceId")
    return UNDEFINED if source_id is None else js_string(source_id)


def audio_base_latency(r: Reader) -> Any:
    engine = _engine(r)
    if not (engine.is_android() or engine.is_webkit()):
        return -2
    if r.skip_reason(AUDIO_LIVE) == "unsupported":
        return -1
    latency = r.get(AUDIO_LIVE, "baseLatency")
    if latency is None or latency is UNDEFINED:
        return -1
    if not math.isfinite(plain_number(latency)):
        return -3
    return latency


def date_time_locale(r: Reader) -> Any:
    has_intl, has_dtf = r.fields(INTL, "intl", "dateTimeFormat")
    if not has_intl:
        return -1
    if not has_dtf:
        return -2
    locale = r.get(INTL, "locale")
    if not locale and locale != "":
        return -3
    return locale


def _gl_string(value: Any, *, fallback: bool) -> Any:
    """``gl.getParameter(x)?.toString()`` optionally followed by ``|| ''``."""
    text = UNDEFINED if value is None or value is UNDEFINED else js_string(value)
    if fallback and not js_truthy(text):
        return ""
    return text


def webgl_basics(r: Reader) -> Any:
    if webgl_params_context(r) is None:
        return -1
    if not r.get(WEBGL, "getParameterIsFunction"):
        return -2
    engine = _engine(r)
    status = r.get(WEBGL, "debugRendererInfo")
    if engine.is_gecko():
        debug = False
    elif status == "skipped":
        raise MissingInput([r.missing(WEBGL, "field-missing", "unmaskedVendor")])
    else:
        debug = status == "available"
    version, vendor_, renderer, shading = r.fields(
        WEBGL, "version", "vendor", "renderer", "shadingLanguageVersion"
    )
    return {
        "version": _gl_string(version, fallback=True),
        "vendor": _gl_string(vendor_, fallback=True),
        "vendorUnmasked": _gl_string(r.get(WEBGL, "unmaskedVendor"), fallback=False)
        if debug
        else "",
        "renderer": _gl_string(renderer, fallback=True),
        "rendererUnmasked": _gl_string(r.get(WEBGL, "unmaskedRenderer"), fallback=False)
        if debug
        else "",
        "shadingLanguageVersion": _gl_string(shading, fallback=True),
    }


def webgl_extensions(r: Reader) -> Any:
    if webgl_params_context(r) is None:
        return -1
    if not r.get(WEBGL, "getParameterIsFunction"):
        return -2
    engine = _engine(r)
    extensions, attributes, constants, parameters, extension_constants, precisions = r.fields(
        WEBGL,
        "extensions",
        "contextAttributes",
        "constants",
        "parameters",
        "extensionConstants",
        "shaderPrecisions",
    )
    context_attributes = [
        f"{js_string(name)}={js_string(value)}" for name, value in attributes or ()
    ]
    parameter_list = []
    uses: Counter[int] = Counter()
    for name, code in constants:
        entry = f"{js_string(name)}={js_string(code)}"
        if code in VALID_CONTEXT_PARAMETERS:
            uses[code] += 1
            entry += f"={js_string(parameters[js_string(code)])}"
        parameter_list.append(entry)
        if uses[code] > CONSTANT_NAMES_MAX:
            raise MissingInput([r.missing(WEBGL, "malformed", "constants")])
    extension_parameters = []
    unsupported = []
    if len(set(extensions or ())) < len(extensions or ()):
        # A browser lists an extension once. Each name adds all the constants of its extension.
        raise MissingInput([r.missing(WEBGL, "malformed", "extensions")])
    for name in extensions or ():
        if (name == "WEBGL_debug_renderer_info" and engine.is_gecko()) or (
            name == "WEBGL_polygon_mode" and (engine.is_chromium() or engine.is_webkit())
        ):
            continue
        entries = extension_constants.get(name, "missing")
        if entries in ("missing", "skipped"):
            where = f"extensionConstants.{js_string(name)}"
            raise MissingInput([r.missing(WEBGL, "field-missing", where)])
        if entries is None:
            unsupported.append(name)
            continue
        for entry in entries:
            constant, code = entry[0], entry[1]
            text = f"{js_string(constant)}={js_string(code)}"
            if code in VALID_EXTENSION_PARAMETERS:
                text += f"={js_string(entry[2])}"
            extension_parameters.append(text)
    shader_precisions = []
    for shader in SHADER_TYPES:
        for precision in PRECISION_TYPES:
            values = precisions.get(f"{shader}.{precision}") or []
            shader_precisions.append(f"{shader}.{precision}={js_string(list(values))}")
    return {
        "contextAttributes": context_attributes,
        "parameters": js_sort(parameter_list),
        "shaderPrecisions": shader_precisions,
        "extensions": extensions,
        "extensionParameters": js_sort(extension_parameters),
        "unsupportedExtensions": unsupported,
    }


# ── adapter ─────────────────────────────────────────────────────────────────────────────────


def _probes(*keys: str) -> Requirement:
    return Requirement(API, tuple(f"probes.{k}" for k in keys))


def _c(name: str, fn: Any, *requires: Requirement, engine: bool = False) -> Component:
    return Component(name, tuple(requires) + (ENGINE if engine else ()), fn)


_COMPONENTS = (
    _c("userAgentData", user_agent_data,
       Requirement(UACH, ("brands", "mobile", "platform", "highEntropy", "highEntropyError"))),
    _c("fonts", fonts, Requirement(FONTS, ("probeSets.fpjs-52",))),
    _c("domBlockers", dom_blockers,
       Requirement(ADBLOCK, ("blockedSelectors",), when="WebKit or Android"), engine=True),
    _c("fontPreferences", font_preferences, Requirement(FONTS, ("preferences.fpjs",)),
       engine=True),
    _c("audio", audio, Requirement(AUDIO, ("pcmSha256", "sumAbs")), engine=True),
    _c("screenFrame", screen_frame,
       Requirement(SCREEN, ("width", "height", "availWidth", "availHeight", "availLeft",
                            "availTop")),
       engine=True),
    _c("canvas", canvas,
       Requirement(CANVAS, ("variants[fpjs-text]", "variants[fpjs-geometry]")), engine=True),
    _c("osCpu", os_cpu, Requirement(NAV, ("oscpu",))),
    _c("languages", languages,
       Requirement(NAV, ("language", "userLanguage", "browserLanguage", "systemLanguage",
                         "languages")),
       engine=True),
    _c("colorDepth", color_depth, Requirement(SCREEN, ("colorDepth",))),
    _c("deviceMemory", device_memory, Requirement(HW, ("deviceMemory",))),
    _c("screenResolution", screen_resolution, Requirement(SCREEN, ("width", "height")),
       engine=True),
    _c("hardwareConcurrency", hardware_concurrency, Requirement(HW, ("hardwareConcurrency",)),
       engine=True),
    _c("timezone", timezone,
       Requirement(INTL, ("dateTimeFormat", "timeZone", "timezoneOffsetJanuary",
                          "timezoneOffsetJuly"))),
    _c("sessionStorage", session_storage, Requirement(STORAGE, ("apis.sessionStorage",))),
    _c("localStorage", local_storage, Requirement(STORAGE, ("apis.localStorage",))),
    _c("indexedDB", indexed_db, Requirement(STORAGE, ("apis.indexedDB",)), engine=True),
    _c("openDatabase", open_database, Requirement(STORAGE, ("apis.openDatabase",))),
    _c("cpuClass", cpu_class, Requirement(NAV, ("cpuClass",))),
    _c("platform", platform, Requirement(NAV, ("platform",)), engine=True),
    _c("plugins", plugins, Requirement(NAV, ("plugins",))),
    _c("touchSupport", touch_support, Requirement(HW, ("maxTouchPoints", "msMaxTouchPoints")),
       _probes("call:document.createEvent(TouchEvent)", "in:window.ontouchstart")),
    _c("vendor", vendor, Requirement(NAV, ("vendor",))),
    _c("vendorFlavors", vendor_flavors, _probes(*(f"obj:window.{k}" for k in VENDOR_FLAVORS))),
    _c("cookiesEnabled", cookies_enabled, Requirement(PRIVACY, ("cookieWriteTest",))),
    _c("colorGamut", color_gamut, Requirement(MQ, ("matches",))),
    _c("invertedColors", inverted_colors, Requirement(MQ, ("matches",))),
    _c("forcedColors", forced_colors, Requirement(MQ, ("matches",))),
    _c("monochrome", monochrome, Requirement(MQ, ("monochrome",))),
    _c("contrast", contrast, Requirement(MQ, ("matches",))),
    _c("reducedMotion", reduced_motion, Requirement(MQ, ("matches",))),
    _c("reducedTransparency", reduced_transparency, Requirement(MQ, ("matches",))),
    _c("hdr", hdr, Requirement(MQ, ("matches",))),
    _c("math", math_values, Requirement(MATH, tuple(f"results.fpjs.{k}" for k in MATH_KEYS))),
    _c("pdfViewerEnabled", pdf_viewer_enabled, Requirement(NAV, ("pdfViewerEnabled",))),
    _c("architecture", architecture, Requirement(MATH, ("nanSignByte",))),
    _c("applePay", apple_pay, Requirement(PAY, ("applePay",)),
       Requirement(PRIVACY, ("crossOriginAncestor",))),
    _c("privateClickMeasurement", private_click_measurement,
       Requirement(PRIVACY, ("attributionSourceId",))),
    _c("audioBaseLatency", audio_base_latency,
       Requirement(AUDIO_LIVE, ("baseLatency",), when="WebKit or Android"), engine=True),
    _c("dateTimeLocale", date_time_locale,
       Requirement(INTL, ("intl", "dateTimeFormat", "locale"))),
    _c("webGlBasics", webgl_basics,
       Requirement(WEBGL, ("contextType", "getParameterIsFunction", "debugRendererInfo", "version",
                           "vendor", "renderer", "shadingLanguageVersion", "unmaskedVendor",
                           "unmaskedRenderer")),
       engine=True),
    _c("webGlExtensions", webgl_extensions,
       Requirement(WEBGL, ("contextType", "getParameterIsFunction", "extensions",
                           "contextAttributes", "constants", "parameters", "extensionConstants",
                           "shaderPrecisions")),
       engine=True),
)  # fmt: skip


def canonical_string(components: Mapping[str, Any]) -> str:
    """``componentsToCanonicalString``: sorted ``key:JSON`` (or ``key:error``), ``|``-joined."""
    parts = []
    for key in js_sort(components.keys()):
        value = components[key]
        text = "error" if isinstance(value, JsError) else json_stringify(value)
        escaped = re.sub(r"([:|\\])", r"\\\1", key)
        parts.append(f"{escaped}:{'undefined' if text is None else text}")
    return "|".join(parts)


class FingerprintJS(ComponentAdapter):
    """FingerprintJS open-source ``visitorId``, version 5.3.0."""

    id = "fingerprintjs-v1"
    target = Target(
        service="FingerprintJS (open source)",
        version="5.3.0",
        license="MIT",
        source="npm:@fingerprintjs/fingerprintjs@5.3.0",
        homepage="https://github.com/fingerprintjs/fingerprintjs",
    )
    fidelity = Fidelity.EXACT
    components = _COMPONENTS
    notes = (
        "Open-source FingerprintJS visitorId only; Fingerprint Pro identifiers are server-side "
        "state and are not reproduced (fidelity D).",
    )

    def combine(self, components: Mapping[str, Any]) -> str:
        return murmur3_x64_128_hex(canonical_string(components))

    def check(self, value: Any) -> None:
        if not isinstance(value, JsError):  # a source that threw is written as "error"
            json_stringify(value)
