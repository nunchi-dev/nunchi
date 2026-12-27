"""CreepJS's stable fingerprint and its FP ID, from the loose fingerprint.

Ported from CreepJS (https://github.com/abrahamjuliot/creepjs, MIT; see THIRD_PARTY_LICENSES.md)
at commit 10aa6724cd33a1015db1574211890518cd04f0cc, file ``docs/creep.js``: the object literal
``creep``, its helpers ``hardenEntropy``, ``hardenGPU``, ``getBraveUnprotectedParameters`` and
``caniuse``, and ``hashify``.

CreepJS measures a loose fingerprint ``fp`` (``window.Fingerprint`` on its page), then keeps the
members it trusts as ``creep`` (``window.Creep``), and the FP ID it shows is the SHA-256 of
``JSON.stringify(creep)``. What it keeps depends on ``fp`` and on verdicts its modules leave in
module variables rather than in ``fp``: the ``LowerEntropy`` flags and Brave's fingerprinting
protection. :class:`Verdicts` carries those; :func:`assemble` builds ``creep`` and :func:`fp_id`
hashes it.

``fp`` is a JSON value as ``window.Fingerprint`` gives it (a JSON round trip of the original), with
plain ``dict``, ``list``, ``str``, numbers, booleans and ``None``. A member that is absent reads as
``undefined``, as in JavaScript, and reading a member of ``undefined`` or ``null`` raises
:class:`TypeError` where CreepJS's own code would throw.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Final

from nunchi_analysis.adapters.jsvalue import (
    UNDEFINED,
    js_string,
    js_truthy,
    json_stringify,
    utf8_like_text_encoder,
)

__all__ = [
    "BRAVE_BLOCKED_WEBGL_PARAMETERS",
    "FORCE_RENEW",
    "LOWER_ENTROPY_FLAGS",
    "Verdicts",
    "assemble",
    "fp_id",
]

FORCE_RENEW: Final = 1737085481442
"""``creep.forceRenew``: a constant CreepJS changes to give every visitor a new FP ID."""

LOWER_ENTROPY_FLAGS: Final = (
    "AUDIO",
    "CANVAS",
    "FONTS",
    "SCREEN",
    "TIME_ZONE",
    "WEBGL",
    "IFRAME_SCREEN",
)
"""The members of CreepJS's module variable ``LowerEntropy``. A module sets one when it sees that
the browser lowers or randomizes that surface, and ``creep`` then leaves the surface out."""

BRAVE_BLOCKED_WEBGL_PARAMETERS: Final = frozenset(
    {
        "FRAGMENT_SHADER.HIGH_FLOAT.precision",
        "FRAGMENT_SHADER.HIGH_FLOAT.rangeMax",
        "FRAGMENT_SHADER.HIGH_FLOAT.rangeMin",
        "FRAGMENT_SHADER.HIGH_INT.precision",
        "FRAGMENT_SHADER.HIGH_INT.rangeMax",
        "FRAGMENT_SHADER.HIGH_INT.rangeMin",
        "FRAGMENT_SHADER.LOW_FLOAT.precision",
        "FRAGMENT_SHADER.LOW_FLOAT.rangeMax",
        "FRAGMENT_SHADER.LOW_FLOAT.rangeMin",
        "FRAGMENT_SHADER.MEDIUM_FLOAT.precision",
        "FRAGMENT_SHADER.MEDIUM_FLOAT.rangeMax",
        "FRAGMENT_SHADER.MEDIUM_FLOAT.rangeMin",
        "MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS",
        "MAX_COMBINED_UNIFORM_BLOCKS",
        "MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS",
        "MAX_DRAW_BUFFERS_WEBGL",
        "MAX_FRAGMENT_INPUT_COMPONENTS",
        "MAX_FRAGMENT_UNIFORM_BLOCKS",
        "MAX_FRAGMENT_UNIFORM_COMPONENTS",
        "MAX_TEXTURE_MAX_ANISOTROPY_EXT",
        "MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS",
        "MAX_UNIFORM_BUFFER_BINDINGS",
        "MAX_VARYING_COMPONENTS",
        "MAX_VERTEX_OUTPUT_COMPONENTS",
        "MAX_VERTEX_UNIFORM_BLOCKS",
        "MAX_VERTEX_UNIFORM_COMPONENTS",
        "SHADING_LANGUAGE_VERSION",
        "UNMASKED_RENDERER_WEBGL",
        "UNMASKED_VENDOR_WEBGL",
        "VERSION",
        "VERTEX_SHADER.HIGH_FLOAT.precision",
        "VERTEX_SHADER.HIGH_FLOAT.rangeMax",
        "VERTEX_SHADER.HIGH_FLOAT.rangeMin",
        "VERTEX_SHADER.HIGH_INT.precision",
        "VERTEX_SHADER.HIGH_INT.rangeMax",
        "VERTEX_SHADER.HIGH_INT.rangeMin",
        "VERTEX_SHADER.LOW_FLOAT.precision",
        "VERTEX_SHADER.LOW_FLOAT.rangeMax",
        "VERTEX_SHADER.LOW_FLOAT.rangeMin",
        "VERTEX_SHADER.MEDIUM_FLOAT.precision",
        "VERTEX_SHADER.MEDIUM_FLOAT.rangeMax",
        "VERTEX_SHADER.MEDIUM_FLOAT.rangeMin",
    }
)
"""``getBraveUnprotectedParameters``'s set: WebGL parameters ``creep`` drops under Brave's
fingerprinting protection."""

_PRIVACY_RESISTANCE: Final = re.compile(r"^(tor browser|firefox)$", re.IGNORECASE)


@dataclass(frozen=True)
class Verdicts:
    """What ``creep`` reads besides ``fp``.

    ``lower_entropy`` maps each of :data:`LOWER_ENTROPY_FLAGS` to whether it is set (a missing flag
    is unset); ``brave_fingerprinting_blocking`` is CreepJS's ``braveFingerprintingBlocking``: a
    Brave browser whose fingerprinting protection is in its default or strict mode.
    """

    lower_entropy: Mapping[str, bool] = field(default_factory=dict)
    brave_fingerprinting_blocking: bool = False

    def __post_init__(self) -> None:
        unknown = set(self.lower_entropy) - set(LOWER_ENTROPY_FLAGS)
        if unknown:
            raise ValueError(f"unknown LowerEntropy flags: {sorted(unknown)}")

    def lowered(self, flag: str) -> bool:
        return bool(self.lower_entropy.get(flag, False))


def _get(obj: Any, key: str) -> Any:
    """``obj[key]`` with JavaScript's rules for the values a JSON document holds."""
    if obj is UNDEFINED or obj is None:
        raise TypeError(f"cannot read properties of {js_string(obj)} (reading '{key}')")
    if isinstance(obj, Mapping):
        return obj.get(key, UNDEFINED)
    if isinstance(obj, list) and key == "length":
        return len(obj)
    if isinstance(obj, list) and key.isdigit() and str(int(key)) == key:
        index = int(key)
        return obj[index] if index < len(obj) else UNDEFINED
    return UNDEFINED


def _path(obj: Any, *keys: str) -> Any:
    for key in keys:
        obj = _get(obj, key)
    return obj


def _spread(obj: Any) -> dict[str, Any]:
    """The members ``{...obj}`` copies."""
    if isinstance(obj, Mapping):
        return dict(obj)
    if isinstance(obj, str):
        return {str(i): char for i, char in enumerate(obj)}
    if isinstance(obj, list):
        return {str(i): item for i, item in enumerate(obj)}
    return {}


def _caniuse(read: Callable[[], Any]) -> Any:
    """``caniuse(() => read)``: the value, or ``undefined`` where reading it throws."""
    try:
        return read()
    except (TypeError, LookupError):
        return UNDEFINED


def _not(value: Any) -> bool:
    return not js_truthy(value)


def _harden_entropy(worker_scope: Any, prop: Any) -> Any:
    """``hardenEntropy``: keep ``prop`` unless the worker scope distrusts the locale."""
    if _not(worker_scope):
        return prop
    if js_truthy(_get(worker_scope, "localeEntropyIsTrusty")) and js_truthy(
        _get(worker_scope, "localeIntlEntropyIsTrusty")
    ):
        return prop
    return UNDEFINED


def _harden_gpu(canvas_webgl: Any) -> dict[str, Any]:
    """``hardenGPU``: the compressed renderer and the vendor, unless the GPU guess is weak."""
    gpu = _get(canvas_webgl, "gpu")
    confidence = _get(gpu, "confidence")
    compressed = _get(gpu, "compressedGPU")
    if confidence == "low":
        return {}
    return {
        "UNMASKED_RENDERER_WEBGL": compressed,
        "UNMASKED_VENDOR_WEBGL": _path(canvas_webgl, "parameters", "UNMASKED_VENDOR_WEBGL"),
    }


def _brave_unprotected(parameters: Any) -> dict[str, Any]:
    """``getBraveUnprotectedParameters`` (``Object.keys`` order, blocked names left out)."""
    return {
        key: value
        for key, value in _spread(parameters).items()
        if key not in BRAVE_BLOCKED_WEBGL_PARAMETERS
    }


def _loose_user_agent_data(user_agent_data: Any) -> dict[str, Any]:
    return {**_spread(user_agent_data), "brandsVersion": UNDEFINED, "uaFullVersion": UNDEFINED}


def _navigator(fp: Any) -> Any:
    nav = _get(fp, "navigator")
    if _not(nav) or js_truthy(_get(nav, "lied")):
        return UNDEFINED
    user_agent_data = _get(nav, "userAgentData")
    return {
        "bluetoothAvailability": _get(nav, "bluetoothAvailability"),
        "device": _get(nav, "device"),
        "deviceMemory": _get(nav, "deviceMemory"),
        "hardwareConcurrency": _get(nav, "hardwareConcurrency"),
        "maxTouchPoints": _get(nav, "maxTouchPoints"),
        "oscpu": _get(nav, "oscpu"),
        "platform": _get(nav, "platform"),
        "system": _get(nav, "system"),
        "userAgentData": _loose_user_agent_data(
            user_agent_data if js_truthy(user_agent_data) else {}
        ),
        "vendor": _get(nav, "vendor"),
    }


def _screen(fp: Any, verdicts: Verdicts, resist: bool) -> Any:
    screen = _get(fp, "screen")
    if _not(screen) or js_truthy(_get(screen, "lied")) or resist or verdicts.lowered("SCREEN"):
        return UNDEFINED
    return _harden_entropy(
        _get(fp, "workerScope"),
        {
            "height": _get(screen, "height"),
            "width": _get(screen, "width"),
            "pixelDepth": _get(screen, "pixelDepth"),
            "colorDepth": _get(screen, "colorDepth"),
            "lied": _get(screen, "lied"),
        },
    )


def _worker_scope(fp: Any, verdicts: Verdicts) -> Any:
    scope = _get(fp, "workerScope")
    if _not(scope) or js_truthy(_get(scope, "lied")):
        return UNDEFINED
    brave = verdicts.brave_fingerprinting_blocking
    time_zone = verdicts.lowered("TIME_ZONE")
    trusted_gpu = _path(scope, "gpu", "confidence") != "low"
    return {
        "deviceMemory": UNDEFINED if brave else _get(scope, "deviceMemory"),
        "hardwareConcurrency": UNDEFINED if brave else _get(scope, "hardwareConcurrency"),
        "language": _get(scope, "language") if not time_zone else UNDEFINED,
        "platform": _get(scope, "platform"),
        "system": _get(scope, "system"),
        "device": _get(scope, "device"),
        "timezoneLocation": (
            _harden_entropy(scope, _get(scope, "timezoneLocation")) if not time_zone else UNDEFINED
        ),
        "webglRenderer": _path(scope, "gpu", "compressedGPU") if trusted_gpu else UNDEFINED,
        "webglVendor": _get(scope, "webglVendor") if trusted_gpu else UNDEFINED,
        "userAgentData": _loose_user_agent_data(_get(scope, "userAgentData")),
    }


def _canvas2d(canvas2d: Any) -> Any:
    if _not(canvas2d):
        return UNDEFINED
    lied = _get(canvas2d, "lied")
    data: Any = UNDEFINED
    if _not(lied):
        data = {"lied": lied}
        for key in ("dataURI", "paintURI", "textURI", "emojiURI"):
            data[key] = _get(canvas2d, key)
    if _not(_get(canvas2d, "liedTextMetrics")):
        data = {
            **_spread(data if js_truthy(data) else {}),
            "textMetricsSystemSum": _get(canvas2d, "textMetricsSystemSum"),
            "emojiSet": _get(canvas2d, "emojiSet"),
        }
    return data


def _canvas_webgl(fp: Any, verdicts: Verdicts) -> Any:
    gl = _get(fp, "canvasWebgl")
    if _not(gl) or js_truthy(_get(gl, "lied")) or verdicts.lowered("WEBGL"):
        return UNDEFINED
    if verdicts.brave_fingerprinting_blocking:
        return {
            "parameters": {
                **_brave_unprotected(_get(gl, "parameters")),
                **_harden_gpu(gl),
            }
        }
    canvas2d = _get(fp, "canvas2d")
    if (js_truthy(canvas2d) and js_truthy(_get(canvas2d, "lied"))) or verdicts.lowered("CANVAS"):
        # CreepJS distrusts the images
        kept = {
            key: _get(gl, key) for key in ("extensions", "gpu", "lied", "parameterOrExtensionLie")
        }
    else:
        kept = _spread(gl)
    return {**kept, "parameters": {**_spread(_get(gl, "parameters")), **_harden_gpu(gl)}}


def _css_media(fp: Any, verdicts: Verdicts, resist: bool) -> Any:
    css_media = _get(fp, "cssMedia")
    if _not(css_media):
        return UNDEFINED

    def media(name: str) -> Any:
        return _caniuse(lambda: _path(css_media, "mediaCSS", name))

    brave = verdicts.brave_fingerprinting_blocking
    screen_lowered = verdicts.lowered("SCREEN") or verdicts.lowered("IFRAME_SCREEN")
    return {
        "reducedMotion": media("prefers-reduced-motion"),
        "colorScheme": UNDEFINED if brave else media("prefers-color-scheme"),
        "monochrome": media("monochrome"),
        "invertedColors": media("inverted-colors"),
        "forcedColors": media("forced-colors"),
        "anyHover": media("any-hover"),
        "hover": media("hover"),
        "anyPointer": media("any-pointer"),
        "pointer": media("pointer"),
        "colorGamut": media("color-gamut"),
        "screenQuery": (
            UNDEFINED
            if resist or screen_lowered
            else _harden_entropy(
                _get(fp, "workerScope"), _caniuse(lambda: _get(css_media, "screenQuery"))
            )
        ),
    }


def _timezone(fp: Any, verdicts: Verdicts) -> Any:
    timezone = _get(fp, "timezone")
    if _not(timezone) or js_truthy(_get(timezone, "lied")) or verdicts.lowered("TIME_ZONE"):
        return UNDEFINED
    return {
        "locationMeasured": _harden_entropy(
            _get(fp, "workerScope"), _get(timezone, "locationMeasured")
        ),
        "lied": _get(timezone, "lied"),
    }


def _offline_audio(fp: Any, verdicts: Verdicts) -> Any:
    audio = _get(fp, "offlineAudioContext")
    if _not(audio):
        return UNDEFINED
    if js_truthy(_get(audio, "lied")) or verdicts.lowered("AUDIO"):
        return UNDEFINED
    return audio


def _fonts(fp: Any, verdicts: Verdicts) -> Any:
    fonts = _get(fp, "fonts")
    if _not(fonts) or js_truthy(_get(fonts, "lied")) or verdicts.lowered("FONTS"):
        return UNDEFINED
    return _get(fonts, "fontFaceLoadFonts")


def _privacy_resist_fingerprinting(fp: Any) -> bool:
    resistance = _get(fp, "resistance")
    if _not(resistance):
        return False
    return _PRIVACY_RESISTANCE.search(js_string(_get(resistance, "privacy"))) is not None


def assemble(fp: Any, verdicts: Verdicts | None = None) -> dict[str, Any]:
    """CreepJS's ``creep`` for the loose fingerprint ``fp``.

    Members CreepJS leaves ``undefined`` are present as :data:`UNDEFINED`, which
    :func:`json_stringify` drops as ``JSON.stringify`` does.
    """
    verdicts = verdicts or Verdicts()
    resist = _privacy_resist_fingerprinting(fp)
    css = _get(fp, "css")
    return {
        "navigator": _navigator(fp),
        "screen": _screen(fp, verdicts, resist),
        "workerScope": _worker_scope(fp, verdicts),
        "media": _get(fp, "media"),
        "canvas2d": _canvas2d(_get(fp, "canvas2d")),
        "canvasWebgl": _canvas_webgl(fp, verdicts),
        "cssMedia": _css_media(fp, verdicts, resist),
        "css": UNDEFINED if _not(css) else _path(css, "system", "fonts"),
        "timezone": _timezone(fp, verdicts),
        "offlineAudioContext": _offline_audio(fp, verdicts),
        "fonts": _fonts(fp, verdicts),
        "forceRenew": FORCE_RENEW,
    }


def fp_id(creep: Any) -> str:
    """``hashify(creep)``: the SHA-256 of ``JSON.stringify(creep)``, UTF-8, in lowercase hex."""
    text = json_stringify(creep)
    # `${JSON.stringify(undefined)}` is the string "undefined"
    return hashlib.sha256(utf8_like_text_encoder("undefined" if text is None else text)).hexdigest()
