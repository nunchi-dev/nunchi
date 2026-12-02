"""Readers for raw shapes that several derivations share (W2 collectors, render.* signals).

They are pure, versioned with the ids that use them, and return ``None`` (or empty) when the raw
value does not have the expected shape, so a collector change makes a derivation skip instead of
guessing.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Final

__all__ = ["WEBGL_CONTEXTS", "WebglIdentity", "detected_fonts", "webgl_identity"]

WEBGL_CONTEXTS: Final = ("webgl", "webgl2")
"""Sub-objects of ``render.webgl-params`` raw, in the order their identity is read."""


@dataclass(frozen=True, slots=True)
class WebglIdentity:
    """GPU vendor and renderer strings of ``render.webgl-params`` and where they were read.

    ``*_path`` are paths inside the raw value (for citations), ``None`` when not found.
    """

    vendor: str | None
    renderer: str | None
    vendor_path: tuple[str, ...] | None
    renderer_path: tuple[str, ...] | None


def _text_at(raw: Mapping[str, Any], *path: str) -> str | None:
    value: Any = raw
    for key in path:
        if not isinstance(value, Mapping):
            return None
        value = value.get(key)
    return value if isinstance(value, str) and value else None


def webgl_identity(raw: Any) -> WebglIdentity:
    """Unmasked vendor and renderer from the first WebGL context that reports them.

    Each context (``webgl``, then ``webgl2``) is read as ``unmaskedVendor``/``unmaskedRenderer``
    (``WEBGL_debug_renderer_info``), falling back to its ``VENDOR``/``RENDERER`` parameters:
    Gecko does not query the deprecated extension and reports the unmasked values there.
    """
    if isinstance(raw, Mapping):
        for context in WEBGL_CONTEXTS:
            sub = raw.get(context)
            if not isinstance(sub, Mapping):
                continue
            found: dict[str, tuple[str, tuple[str, ...]]] = {}
            for name, unmasked, parameter in (
                ("vendor", "unmaskedVendor", "VENDOR"),
                ("renderer", "unmaskedRenderer", "RENDERER"),
            ):
                for path in ((unmasked,), ("parameters", parameter)):
                    text = _text_at(sub, *path)
                    if text is not None:
                        found[name] = (text, (context, *path))
                        break
            if found:
                vendor, renderer = found.get("vendor"), found.get("renderer")
                return WebglIdentity(
                    vendor=vendor[0] if vendor else None,
                    renderer=renderer[0] if renderer else None,
                    vendor_path=vendor[1] if vendor else None,
                    renderer_path=renderer[1] if renderer else None,
                )
    return WebglIdentity(None, None, None, None)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def detected_fonts(raw: Any) -> list[str] | None:
    """Installed families of ``render.fonts`` by the FingerprintJS method (``fonts-detected-v1``).

    A probed family is installed when any of its measured widths or heights (``sizes``: the test
    string set in the family with each base family as fallback) differs from that base family's
    own size (``base``). Returns the families in probe order, or ``None`` when the raw value does
    not have this shape.
    """
    if not isinstance(raw, Mapping):
        return None
    families, sizes, base = raw.get("families"), raw.get("sizes"), raw.get("base")
    if not (isinstance(families, list) and isinstance(sizes, list) and isinstance(base, list)):
        return None
    if len(families) != len(sizes):
        return None
    reference: list[Any] = []
    for pair in base:
        if not isinstance(pair, list) or len(pair) != 2:
            return None
        reference.extend(pair)
    detected: list[str] = []
    for family, measured in zip(families, sizes, strict=True):
        if not isinstance(family, str) or not isinstance(measured, list):
            continue
        if len(measured) != len(reference) or not all(_is_number(v) for v in measured):
            continue
        if any(value != fallback for value, fallback in zip(measured, reference, strict=True)):
            detected.append(family)
    return detected
