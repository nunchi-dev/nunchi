"""Per-signal normalizers.

Each function receives the raw object of one record in a registry version it lists
(``raw_versions``; the W9 contract §2 shapes are version 2 where the registry bumped the entry)
and returns normalized fields. They follow plan §5.2:

- set-like lists are sorted (UTF-16 order) and their original order is kept in an ``…Order``
  field that is excluded from hashes;
- noisy floats keep their exact value in an aux field and hash a rounded form;
- volatile values (window geometry, battery, output latency, waiting times) stay available but
  are not hashed;
- fields with an unexpected shape are copied unchanged, never dropped.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from nunchi_analysis.canonical import canonical_json
from nunchi_analysis.normalize._registry import register
from nunchi_analysis.normalize.shapes import detected_fonts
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


def _sort_set(out: dict[str, Any], raw: Mapping[str, Any], name: str, order: str = "") -> None:
    value = raw.get(name)
    if _string_list(value):
        out[name] = sorted_strings(value)
        out[order or f"{name}Order"] = list(value)


@register(
    "env.navigator",
    1,
    raw_versions=(1, 2),
    aux=("onLine", "pluginsOrder", "mimeTypesOrder", "ua"),
)
def _navigator(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Plugins and MIME types as sets; ``ua`` holds the parsed user agent (``ua-parse-v1``).

    Version 2 reports each plugin as ``{name, filename, description, mimeTypes}`` (``null`` for a
    falsy entry); those sort by their canonical JSON and ``pluginsOrder`` keeps the names in the
    reported order.
    """
    out = dict(raw)
    plugins = raw.get("plugins")
    if _string_list(plugins):
        _sort_set(out, raw, "plugins")
    elif isinstance(plugins, list) and all(p is None or isinstance(p, Mapping) for p in plugins):
        out["plugins"] = sorted(plugins, key=lambda plugin: utf16_key(canonical_json(plugin)))
        out["pluginsOrder"] = [p.get("name") if isinstance(p, Mapping) else None for p in plugins]
    _sort_set(out, raw, "mimeTypes")
    if isinstance(raw.get("userAgent"), str):
        out["ua"] = parse_user_agent(raw["userAgent"]).as_dict()
    return out


def _brand_set(value: Any) -> tuple[list[str], list[str]] | None:
    """``[{brand, version}]`` as sorted ``brand/version`` strings, and the reported order."""
    if isinstance(value, list) and all(isinstance(item, Mapping) for item in value):
        entries = [f"{item.get('brand')}/{item.get('version')}" for item in value]
        return sorted(entries, key=utf16_key), entries
    return None


_UACH_CONTAINERS = ("highEntropy", "highEntropyExtra")
_UACH_LISTS = ("brands", "fullVersionList", "formFactors")


def _order_name(container: str, name: str) -> str:
    return f"{container}{name[0].upper()}{name[1:]}Order" if container else f"{name}Order"


@register(
    "env.uach",
    1,
    raw_versions=(1, 2),
    aux=tuple(_order_name(c, n) for c in ("", *_UACH_CONTAINERS) for n in _UACH_LISTS),
)
def _uach(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Brand lists become sorted ``brand/version`` strings; GREASE brands are kept.

    Version 2 nests the ``getHighEntropyValues`` answers in ``highEntropy`` and
    ``highEntropyExtra``; their brand lists and form factors are sorted the same way.
    """

    def sort_lists(source: Mapping[str, Any], container: str) -> dict[str, Any]:
        normalized = dict(source)
        for name in ("brands", "fullVersionList"):
            brand_set = _brand_set(source.get(name))
            if brand_set is not None:
                normalized[name] = brand_set[0]
                out[_order_name(container, name)] = brand_set[1]
        if _string_list(source.get("formFactors")):
            normalized["formFactors"] = sorted_strings(source["formFactors"])
            out[_order_name(container, "formFactors")] = list(source["formFactors"])
        return normalized

    out: dict[str, Any] = {}
    out.update(sort_lists(raw, ""))
    for container in _UACH_CONTAINERS:
        sub = raw.get(container)
        if isinstance(sub, Mapping):
            out[container] = sort_lists(sub, container)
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


@register("env.screen", 1, raw_versions=(1, 2), aux=_SCREEN_VOLATILE)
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


def _variant_key(item: Mapping[str, Any]) -> str:
    run = item.get("run")
    if isinstance(run, int) and not isinstance(run, bool):
        return f"{item['name']}#{run}"
    return str(item["name"])


@register(
    "render.canvas2d",
    1,
    raw_versions=(1, 2),
    aux=("variantsOrder", "knownAnswerDeviation", "crossSiteDiffers", "crossSiteVariants"),
)
def _canvas2d(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Variants keyed by name (``name#run`` for repeated runs), so their order does not matter;
    noise diagnostics are aux."""
    out = dict(raw)
    variants = raw.get("variants")
    if isinstance(variants, list) and all(
        isinstance(item, Mapping) and isinstance(item.get("name"), str) for item in variants
    ):
        keys = [_variant_key(item) for item in variants]
        if len(set(keys)) == len(keys):
            out["variants"] = {
                key: {name: value for name, value in item.items() if name not in ("name", "run")}
                for key, item in zip(keys, variants, strict=True)
            }
            out["variantsOrder"] = keys
    return out


@register("render.webgl-params", 1, aux=("extensionsOrder", "webgl2ExtensionsOrder"))
def _webgl_params(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The extension lists of the WebGL 1 context and of the separate ``webgl2`` context are sets
    (Brave farbles their order and membership); the reported orders are kept aside."""
    out = dict(raw)
    _sort_set(out, raw, "extensions")
    webgl2 = raw.get("webgl2")
    if isinstance(webgl2, Mapping) and _string_list(webgl2.get("extensions")):
        out["webgl2"] = {**webgl2, "extensions": sorted_strings(webgl2["extensions"])}
        out["webgl2ExtensionsOrder"] = list(webgl2["extensions"])
    return out


@register("render.fonts", 1, raw_versions=(1, 2), aux=("detected",))
def _fonts(raw: Mapping[str, Any]) -> dict[str, Any]:
    """The measurements are hashed as reported (the probe lists and their order are fixed by the
    collector version); ``detected`` adds the installed families (``fonts-detected-v1``)."""
    out = dict(raw)
    detected = detected_fonts(raw)
    if detected is not None:
        out["detected"] = detected
    return out


@register(
    "audio.offline.compressor",
    1,
    raw_versions=(1, 2),
    aux=("sumAbsExact", "pcmSha256"),
)
def _audio_compressor(raw: Mapping[str, Any]) -> dict[str, Any]:
    """``sumAbs`` hashes as 7-decimal text (plan §5.1 example); the exact double stays aside, and
    so does the hash of the samples, which would undo the rounding."""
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


@register(
    "audio.speech-voices",
    1,
    aux=("voicesOrder", "waitedMs", "voicesChangedFired"),
)
def _speech_voices(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Voices as a set ordered by ``voiceURI``, ``name`` and ``lang``. Whether the first list was
    empty, and how long the collector waited, depend on the visit, not on the browser."""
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
