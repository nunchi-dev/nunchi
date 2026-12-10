"""Small value helpers shared by normalizers, derivations, rules and adapters.

All of them are pure and their behaviour is part of the algorithm ids that use them; changing one
means new ids for its callers.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable
from typing import Any, Final

__all__ = [
    "GPU_VENDOR",
    "GPU_VENDOR_V2",
    "GREASE_PLACEHOLDER",
    "gpu_backend",
    "gpu_vendor",
    "initial_ttl",
    "is_grease",
    "normalize_grease",
    "round_decimal",
    "snap_refresh_rate",
    "sorted_strings",
    "split_version",
    "utf16_key",
]

GREASE_PLACEHOLDER: Final = 0x0A0A
"""TLS GREASE values (RFC 8701) are replaced by this constant so a random choice hashes alike."""

_COMMON_REFRESH_RATES: Final = (
    24, 30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 170, 175, 180, 200, 240, 280, 360, 480, 500,
)  # fmt: skip


def utf16_key(text: str) -> bytes:
    """Sort key matching JavaScript's default string order (UTF-16 code units)."""
    return text.encode("utf-16-be", "surrogatepass")


def sorted_strings(values: Iterable[Any]) -> list[str]:
    """Distinct strings of ``values`` in UTF-16 code-unit order; other items are dropped."""
    return sorted({v for v in values if isinstance(v, str)}, key=utf16_key)


def round_decimal(value: float, places: int) -> str:
    """Fixed-point text with ``places`` decimals, rounding half to even on the exact binary value
    (Python ``format`` and Go ``strconv.FormatFloat(x, 'f', places, 64)`` agree). ``-0`` → ``0``.
    """
    if not math.isfinite(value):
        raise ValueError("non-finite values cannot be rounded")
    text = format(value, f".{places}f")
    if text.startswith("-") and set(text[1:]) <= {"0", "."}:
        text = text[1:]
    return text


def snap_refresh_rate(hz: float) -> int:
    """Map an estimated refresh rate to the nearest common panel rate within 5 %, else round."""
    if not math.isfinite(hz) or hz <= 0:
        raise ValueError("refresh rate must be a positive number")
    nearest = min(_COMMON_REFRESH_RATES, key=lambda rate: (abs(rate - hz), rate))
    if abs(nearest - hz) <= nearest * 0.05:
        return nearest
    return round(hz)


_MAJOR: Final = re.compile("[0-9]{1,6}")
"""A major version is one to six ASCII digits. ``str.isdigit`` would also pass superscripts, which
``int`` refuses, and ``int`` refuses digit runs beyond 4300 characters."""


def split_version(version: str | None) -> tuple[int | None, str | None]:
    """``"143.0.7499.40"`` → ``(143, "143.0.7499.40")``. A major that is not one to six ASCII
    digits becomes ``None``."""
    if not version:
        return None, version
    head = version.split(".", 1)[0]
    return (int(head) if _MAJOR.fullmatch(head) else None), version


def initial_ttl(ttl: int) -> int:
    """The initial TTL a stack most likely set: the observed TTL rounded up to 32, 64, 128 or 255,
    as p0f guesses it. The hop count in between depends on the network path, not on the client."""
    for initial in (32, 64, 128):
        if ttl <= initial:
            return initial
    return 255


def is_grease(code: Any) -> bool:
    """RFC 8701 GREASE value: 0x?A?A with both bytes equal (0x0A0A, 0x1A1A, … 0xFAFA)."""
    return (
        isinstance(code, int)
        and not isinstance(code, bool)
        and 0 <= code <= 0xFFFF
        and (code & 0x0F0F) == 0x0A0A
        and (code >> 8) == (code & 0xFF)
    )


def normalize_grease(codes: Iterable[Any]) -> list[Any]:
    """Replace GREASE values by :data:`GREASE_PLACEHOLDER`, keeping order and other values."""
    return [GREASE_PLACEHOLDER if is_grease(code) else code for code in codes]


_GPU_TEXT_NOISE: Final = re.compile(r"\((?:r|tm|c)\)|®|™")
_GPU_VENDORS: Final = (
    ("software", r"swiftshader|llvmpipe|softpipe|lavapipe|software ras|basic render"),
    ("vmware", r"vmware|svga3d"),
    ("virtualbox", r"virtualbox|\bvbox"),
    ("parallels", r"parallels"),
    ("nvidia", r"nvidia|geforce|quadro"),
    ("amd", r"\bamd\b|radeon|\bati\b|advanced micro devices"),
    ("intel", r"intel|\biris\b|\b(?:uhd|hd) graphics"),
    ("apple", r"\bapple\b"),
    ("qualcomm", r"qualcomm|adreno"),
    ("arm", r"\bmali\b|\bmali-|\barm\b"),
    ("imagination", r"powervr|imagination"),
    ("samsung", r"xclipse"),
    ("software", r"^(?:google|google inc\.?|microsoft|microsoft corporation)$"),
)
GPU_VENDOR: Final = "gpu-vendor-v1"
GPU_VENDOR_V2: Final = "gpu-vendor-v2"
"""``gpu-vendor-v1`` with ASCII word boundaries. Under v1 a name next to a letter or digit of
another script, which no driver writes, is found by the Unicode version of the Python that runs
it."""
_GPU_PATTERNS: Final = {
    algo: tuple((vendor, re.compile(pattern, flags)) for vendor, pattern in _GPU_VENDORS)
    for algo, flags in ((GPU_VENDOR, re.NOFLAG), (GPU_VENDOR_V2, re.ASCII))
}


def gpu_vendor(*texts: str | None, algo: str = GPU_VENDOR) -> str | None:
    """GPU vendor family from renderer and vendor strings.

    Pass the most specific text first (unmasked renderer, then unmasked vendor). Returns one of
    ``nvidia amd intel apple qualcomm arm imagination samsung vmware virtualbox parallels
    software`` or ``None`` when nothing is recognisable (for example Brave's generic strings).
    """
    for text in texts:
        if not text:
            continue
        cleaned = _GPU_TEXT_NOISE.sub("", text.lower()).strip()
        for vendor, pattern in _GPU_PATTERNS[algo]:
            if pattern.search(cleaned):
                return vendor
    return None


def gpu_backend(renderer: str | None) -> str | None:
    """Graphics API behind a WebGL renderer string: ``d3d``, ``metal``, ``vulkan``, ``opengl``."""
    if not renderer:
        return None
    text = renderer.lower()
    if "direct3d" in text or "d3d9" in text or "d3d11" in text or "d3d12" in text:
        return "d3d"
    if "metal" in text:
        return "metal"
    if "vulkan" in text:
        return "vulkan"
    if "opengl" in text:
        return "opengl"
    return None
