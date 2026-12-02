"""Per-signal normalizers, version 1.

Each function receives the raw object of one record (registry version 1) and returns normalized
fields. They follow plan §5.2:

- set-like lists are sorted (UTF-16 order) and their original order is kept in an ``…Order``
  field that is excluded from hashes;
- noisy floats keep their exact value in an aux field and hash a rounded form;
- volatile values (window geometry, battery, output latency) stay available but are not hashed;
- fields with an unexpected shape are copied unchanged, never dropped.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from nunchi_analysis.normalize._registry import register
from nunchi_analysis.normalize.shapes import WEBGL_CONTEXTS, detected_fonts
from nunchi_analysis.normalize.useragent import parse_user_agent
from nunchi_analysis.normalize.values import (
    normalize_grease,
    round_decimal,
    snap_refresh_rate,
    sorted_strings,
    utf16_key,
)

__all__: list[str] = []


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _string_list(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _sort_set(out: dict[str, Any], raw: Mapping[str, Any], name: str) -> None:
    value = raw.get(name)
    if _string_list(value):
        out[name] = sorted_strings(value)
        out[f"{name}Order"] = list(value)


@register(
    "env.navigator",
    1,
    aux=("onLine", "pluginsOrder", "mimeTypesOrder", "ua"),
)
def _navigator(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Plugins and MIME types as sets; ``ua`` holds the parsed user agent (``ua-parse-v1``)."""
    out = dict(raw)
    _sort_set(out, raw, "plugins")
    _sort_set(out, raw, "mimeTypes")
    if isinstance(raw.get("userAgent"), str):
        out["ua"] = parse_user_agent(raw["userAgent"]).as_dict()
    return out


@register(
    "env.uach",
    1,
    aux=("brandsOrder", "fullVersionListOrder", "formFactorsOrder"),
)
def _uach(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Brand lists become sorted ``brand/version`` strings; GREASE brands are kept."""
    out = dict(raw)
    for name in ("brands", "fullVersionList"):
        value = raw.get(name)
        if isinstance(value, list) and all(isinstance(item, Mapping) for item in value):
            entries = [f"{item.get('brand')}/{item.get('version')}" for item in value]
            out[name] = sorted(entries, key=utf16_key)
            out[f"{name}Order"] = entries
    _sort_set(out, raw, "formFactors")
    return out


_SCREEN_VOLATILE = (
    "innerWidth",
    "innerHeight",
    "outerWidth",
    "outerHeight",
    "screenX",
    "screenY",
    "visualViewportScale",
    "orientationType",
    "orientationAngle",
    "refreshRateHzExact",
)


@register("env.screen", 1, aux=_SCREEN_VOLATILE)
def _screen(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Window geometry and orientation are volatile; the estimated refresh rate is snapped to
    the nearest common panel rate (within 5 %) and its exact estimate kept aside."""
    out = dict(raw)
    hz = raw.get("refreshRateHz")
    if _number(hz) and hz > 0:
        out["refreshRateHz"] = snap_refresh_rate(float(hz))
        out["refreshRateHzExact"] = hz
    return out


@register(
    "env.device-apis",
    1,
    aux=("battery", "pressure", "gamepads", "devicePosture", "windowControlsOverlay"),
)
def _device_apis(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Battery, compute pressure, connected gamepads and posture change between visits."""
    return dict(raw)


@register("render.canvas2d", 1, aux=("variantsOrder", "knownAnswerDeviation", "crossSiteDiffers"))
def _canvas2d(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Variants keyed by name, so their order does not matter; noise diagnostics are aux."""
    out = dict(raw)
    variants = raw.get("variants")
    if isinstance(variants, list) and all(
        isinstance(item, Mapping) and isinstance(item.get("name"), str) for item in variants
    ):
        names = [item["name"] for item in variants]
        if len(set(names)) == len(names):
            out["variants"] = {
                item["name"]: {key: value for key, value in item.items() if key != "name"}
                for item in variants
            }
            out["variantsOrder"] = names
    return out


@register(
    "render.webgl-params",
    1,
    aux=("webglExtensionsOrder", "webgl2ExtensionsOrder"),
)
def _webgl_params(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Per context (``webgl``, ``webgl2``), the extension list is a set (Brave farbles its order
    and membership); the reported order is kept in ``<context>ExtensionsOrder``."""
    out = dict(raw)
    for context in WEBGL_CONTEXTS:
        sub = raw.get(context)
        if isinstance(sub, Mapping) and _string_list(sub.get("extensions")):
            out[context] = {**sub, "extensions": sorted_strings(sub["extensions"])}
            out[f"{context}ExtensionsOrder"] = list(sub["extensions"])
    return out


@register("render.fonts", 1, aux=("detected",))
def _fonts(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The measurements are hashed as reported (the probe list and its order are fixed by the
    collector version); ``detected`` adds the installed families (``fonts-detected-v1``)."""
    out = dict(raw)
    detected = detected_fonts(raw)
    if detected is not None:
        out["detected"] = sorted_strings(detected)
    return out


@register("audio.offline.compressor", 1, aux=("sumAbsExact",))
def _audio_compressor(raw: Mapping[str, Any]) -> dict[str, Any]:
    """``sumAbs`` hashes as 7-decimal text (plan §5.1 example); the exact double stays aside."""
    out = dict(raw)
    value = raw.get("sumAbs")
    if _number(value):
        out["sumAbs"] = round_decimal(float(value), 7)
        out["sumAbsExact"] = value
    return out


@register("audio.live.props", 1, aux=("outputLatency", "initialState"))
def _audio_live(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Output latency follows the current output device and the initial state follows media
    engagement, so both change between visits of the same browser."""
    return dict(raw)


def _voice_key(item: Mapping[str, Any]) -> tuple[bytes, ...]:
    return tuple(utf16_key(str(item.get(name))) for name in ("voiceURI", "name", "lang"))


@register("audio.speech-voices", 1, aux=("voicesOrder",))
def _speech_voices(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Voices as a set ordered by ``voiceURI``, ``name`` and ``lang``."""
    out = dict(raw)
    voices = raw.get("voices")
    if isinstance(voices, list) and all(isinstance(item, Mapping) for item in voices):
        out["voices"] = sorted((dict(item) for item in voices), key=_voice_key)
        out["voicesOrder"] = [item.get("voiceURI", item.get("name")) for item in voices]
    return out


@register(
    "net.tls.clienthello",
    1,
    aux=("extensions", "paddingLength"),
)
def _clienthello(raw: Mapping[str, Any]) -> dict[str, Any]:
    """GREASE values become 0x0A0A. Extension order is aux because Chrome 110+ shuffles it;
    the sorted list is hashed instead. Padding depends on the SNI length."""
    out = dict(raw)
    for name in ("cipherSuites", "supportedGroups", "keyShareGroups", "supportedVersions"):
        value = raw.get(name)
        if isinstance(value, list):
            out[name] = normalize_grease(value)
    extensions = raw.get("extensions")
    if isinstance(extensions, list):
        normalized = normalize_grease(extensions)
        out["extensions"] = normalized
        if all(_number(code) for code in normalized):
            out["extensionsSorted"] = sorted(normalized)
    return out
