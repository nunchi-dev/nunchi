"""Readers for raw shapes that several derivations share (``render.*`` signals, W9 contract §2).

They are pure, versioned with the ids that use them, and return ``None`` (or empty) when the raw
value does not have the expected shape, so a collector change makes a derivation skip instead of
guessing.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Final

from nunchi_analysis.normalize.values import utf16_key

__all__ = [
    "BASE_FONTS",
    "FontProbe",
    "WebglIdentity",
    "detected_fonts",
    "font_probe",
    "webgl_identity",
]

BASE_FONTS: Final = ("monospace", "sans-serif", "serif")
"""Base families of the offset font probes, in the order of each family's measurements
(``render.fonts`` ``params.baseFonts``)."""


@dataclass(frozen=True, slots=True)
class WebglIdentity:
    """GPU vendor and renderer strings of ``render.webgl-params`` and where they were read.

    ``*_path`` are paths inside the raw value (for citations), ``None`` when not found.
    """

    vendor: str | None
    renderer: str | None
    vendor_path: tuple[str, ...] | None
    renderer_path: tuple[str, ...] | None


def _text(raw: Mapping[str, Any], name: str) -> str | None:
    value = raw.get(name)
    return value if isinstance(value, str) and value else None


def webgl_identity(raw: Any) -> WebglIdentity:
    """Unmasked vendor and renderer of the WebGL 1 context (FingerprintJS shape).

    Reads ``unmaskedVendor``/``unmaskedRenderer`` (``WEBGL_debug_renderer_info``) and falls back to
    ``vendor``/``renderer`` (``getParameter(VENDOR)``/``RENDERER``): Gecko does not query the
    deprecated extension (``debugRendererInfo`` is ``skipped``) and reports the unmasked values
    there. Tagged JavaScript values count as absent.
    """
    found: dict[str, tuple[str, tuple[str, ...]]] = {}
    if isinstance(raw, Mapping):
        for name, unmasked in (("vendor", "unmaskedVendor"), ("renderer", "unmaskedRenderer")):
            for key in (unmasked, name):
                text = _text(raw, key)
                if text is not None:
                    found[name] = (text, (key,))
                    break
    vendor, renderer = found.get("vendor"), found.get("renderer")
    return WebglIdentity(
        vendor=vendor[0] if vendor else None,
        renderer=renderer[0] if renderer else None,
        vendor_path=vendor[1] if vendor else None,
        renderer_path=renderer[1] if renderer else None,
    )


@dataclass(frozen=True, slots=True)
class FontProbe:
    """Families ``render.fonts`` measured and those found installed (``fonts-detected-v1``), each
    sorted in UTF-16 order."""

    probed: tuple[str, ...]
    detected: tuple[str, ...]


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _pair(value: Any) -> tuple[float, float] | None:
    if isinstance(value, list) and len(value) == 2 and all(_is_number(item) for item in value):
        return (value[0], value[1])
    return None


def _reference(baseline: Any) -> tuple[str, Any] | None:
    """``("offset", [size per base])`` or ``("width", {base widths})``; ``None`` otherwise."""
    if isinstance(baseline, Mapping):
        if set(baseline) != set(BASE_FONTS):
            return None
        pairs = [_pair(baseline[base]) for base in BASE_FONTS]
        if all(pair is not None for pair in pairs):
            return "offset", pairs
        if all(_is_number(baseline[base]) for base in BASE_FONTS):
            return "width", {baseline[base] for base in BASE_FONTS}
        return None
    if _is_number(baseline):
        return "width", {baseline}
    if isinstance(baseline, list) and baseline and all(_is_number(item) for item in baseline):
        return "width", set(baseline)
    return None


def _installed(measured: Any, reference: tuple[str, Any]) -> bool | None:
    kind, expected = reference
    if kind == "offset":
        if not isinstance(measured, list) or len(measured) != len(BASE_FONTS):
            return None
        pairs = [_pair(item) for item in measured]
        if any(pair is None for pair in pairs):
            return None
        return any(pair != base for pair, base in zip(pairs, expected, strict=True))
    if not _is_number(measured):
        return None
    return measured not in expected


def font_probe(raw: Any) -> FontProbe | None:
    """Families measured and found installed by the ``render.fonts`` probe sets
    (``fonts-detected-v1``).

    Each probe set (``probeSets``: FingerprintJS, ThumbmarkJS, ClientJS and W2's own list) records
    measurements, not verdicts. An offset set measures ``[width, height]`` of the test string in
    the family with each base family as fallback; the family is installed when any of the three
    differs from that base family's own size (``baseline``), as FingerprintJS and ClientJS decide.
    The ThumbmarkJS set measures one width per family; the family is installed when the width
    equals none of the base widths, as ThumbmarkJS decides. A family counts as installed when any
    set finds it. Measurements of another shape are left out of both lists. Returns ``None`` when
    no probe set has a usable shape.
    """
    if not isinstance(raw, Mapping):
        return None
    probe_sets = raw.get("probeSets")
    if not isinstance(probe_sets, Mapping):
        return None
    probed: set[str] = set()
    detected: set[str] = set()
    usable = False
    for entry in probe_sets.values():
        if not isinstance(entry, Mapping):
            continue  # thumbmark-90 is null without a canvas
        fonts = entry.get("fonts")
        reference = _reference(entry.get("baseline"))
        if not isinstance(fonts, Mapping) or reference is None:
            continue
        usable = True
        for family, measured in fonts.items():
            installed = _installed(measured, reference)
            if installed is None:
                continue
            probed.add(family)
            if installed:
                detected.add(family)
    if not usable:
        return None
    return FontProbe(
        probed=tuple(sorted(probed, key=utf16_key)),
        detected=tuple(sorted(detected, key=utf16_key)),
    )


def detected_fonts(raw: Any) -> list[str] | None:
    """Installed families of ``render.fonts`` (``fonts-detected-v1``), sorted.

    See ``font_probe``.
    """
    probe = font_probe(raw)
    return list(probe.detected) if probe is not None else None
