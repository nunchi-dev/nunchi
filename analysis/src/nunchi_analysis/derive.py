"""Derived values that the registry declares per signal (``derived:`` entries).

Each derivation is a pure function of one raw record, registered under its algorithm id. Network
adapters (``ja3-v1``, ``ja4-v1``, …) are computed by the capture server, not here. Derivations
that need inputs the bundle cannot yet provide (blob contents for ``sha256-v1``, reference values
for ``audio-cpu-class-v1``) are not implemented; see docs/proposals/W5-contract.md.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Final

from nunchi_analysis.canonical import canonical_bytes
from nunchi_analysis.contract import SignalResult
from nunchi_analysis.versioning import UnknownAlgorithmError

__all__ = ["Derivation", "compute_derivation", "derivation_algos", "get_derivation"]

DeriveFn = Callable[[SignalResult], Any]


@dataclass(frozen=True, slots=True)
class Derivation:
    """``algo`` computes the registry value ``name`` of ``signal_id`` from one record."""

    algo: str
    signal_id: str
    name: str
    fn: DeriveFn = field(compare=False, repr=False)


_DERIVATIONS: dict[str, Derivation] = {}


def _register(algo: str, signal_id: str, name: str) -> Callable[[DeriveFn], DeriveFn]:
    def decorate(fn: DeriveFn) -> DeriveFn:
        if algo in _DERIVATIONS:
            raise ValueError(f"derivation {algo} is already registered")
        _DERIVATIONS[algo] = Derivation(algo=algo, signal_id=signal_id, name=name, fn=fn)
        return fn

    return decorate


def get_derivation(algo: str) -> Derivation:
    try:
        return _DERIVATIONS[algo]
    except KeyError:
        raise UnknownAlgorithmError(f"unknown derivation {algo!r}") from None


def derivation_algos() -> tuple[str, ...]:
    return tuple(sorted(_DERIVATIONS))


def compute_derivation(algo: str, record: SignalResult) -> Any:
    """Run a derivation on a record of its signal; ``None`` when the record has no raw value."""
    derivation = get_derivation(algo)
    if record.id != derivation.signal_id:
        raise ValueError(f"{algo} derives {derivation.signal_id}, not {record.id}")
    if not record.ok:
        return None
    return derivation.fn(record)


_LONG_RANGE: Final = 2**31
"""Screen and window geometry are WebIDL ``long`` (32-bit) values."""


def _int(raw: Mapping[str, Any], name: str) -> int | None:
    """An integral value in the range of a WebIDL ``long``, else ``None``. A browser cannot report
    geometry outside it, and the differences below then stay far inside the range of a double."""
    value = raw.get(name)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not value.is_integer():
        return None
    if not -_LONG_RANGE <= value < _LONG_RANGE:
        return None
    return int(value)


@_register("screen-insets-v1", "env.screen", "taskbarInsets")
def _taskbar_insets(record: SignalResult) -> Any:
    """Screen area outside the available area per edge: ``{top, right, bottom, left}`` in CSS
    px. ``availLeft`` and ``availTop`` are coordinates in the desktop that spans every screen, and
    the raw shape has no screen origin, so they are insets only on a screen at the desktop's
    origin. Every edge is ``null`` when ``isExtended`` says the desktop spans several screens. The
    two edges of an axis are ``null`` when an input is missing (``availLeft``/``availTop`` are not
    in every browser) or the offset falls outside ``[0, size - available size]``: a screen right
    of, below, left of or above the one at the origin."""
    raw = record.raw
    if not isinstance(raw, Mapping):
        return None
    if raw.get("isExtended") is True:
        return {"bottom": None, "left": None, "right": None, "top": None}
    left, right = _insets(_int(raw, "width"), _int(raw, "availWidth"), _int(raw, "availLeft"))
    top, bottom = _insets(_int(raw, "height"), _int(raw, "availHeight"), _int(raw, "availTop"))
    return {"bottom": bottom, "left": left, "right": right, "top": top}


def _insets(size: int | None, available: int | None, offset: int | None) -> tuple[Any, Any]:
    """The insets before and after the available area on one axis, or ``None`` for both."""
    if size is None or available is None or offset is None:
        return None, None
    if not 0 <= offset <= size - available:
        return None, None
    return offset, size - available - offset


@_register("window-chrome-v1", "env.screen", "browserChrome")
def _browser_chrome(record: SignalResult) -> Any:
    """Browser frame size: outer minus inner window size, ``{width, height}`` in CSS px."""
    raw = record.raw
    if not isinstance(raw, Mapping):
        return None
    sizes = [_int(raw, name) for name in ("outerWidth", "innerWidth", "outerHeight", "innerHeight")]
    outer_w, inner_w, outer_h, inner_h = sizes
    return {
        "height": outer_h - inner_h if outer_h is not None and inner_h is not None else None,
        "width": outer_w - inner_w if outer_w is not None and inner_w is not None else None,
    }


def _variant_runs(raw: Mapping[str, Any]) -> list[set[bytes]]:
    """Distinct images of each variant rendered several times in one record (``run``)."""
    variants = raw.get("variants")
    images: dict[str, list[bytes]] = {}
    if isinstance(variants, list):
        for item in variants:
            if not isinstance(item, Mapping) or not isinstance(item.get("name"), str):
                continue
            run = item.get("run")
            if not isinstance(run, int) or isinstance(run, bool):
                continue
            image = {k: v for k, v in item.items() if k not in ("name", "run", "error")}
            images.setdefault(item["name"], []).append(canonical_bytes(image))
    return [set(found) for found in images.values() if len(found) > 1]


@_register("canvas-noise-v1", "render.canvas2d", "noiseVerdict")
def _canvas_noise(record: SignalResult) -> Any:
    """Canvas noise verdict: ``per-call`` when repeated renders differ (record runs, or the runs of
    one variant such as ThumbmarkJS's three); ``per-site`` when repeated renders agree but the
    known-answer pattern deviates, which is noise seeded per site or session (Firefox FPP, Brave
    farbling); ``none`` when repeated renders agree and the known-answer pattern is exact;
    ``unknown`` otherwise (a single render, or no known-answer result). ``crossSiteDiffers`` is
    not read: a cross-site frame shares the top-level site that such noise is keyed on, so the
    collector dropped that probe."""
    raw = record.raw
    if not isinstance(raw, Mapping):
        return "unknown"
    runs = record.raw_runs
    differing_runs = len({canonical_bytes(run) for run in runs}) > 1 if runs else False
    variant_runs = _variant_runs(raw)
    if (
        record.stable_across_runs is False
        or differing_runs
        or any(len(found) > 1 for found in variant_runs)
    ):
        return "per-call"
    deviation = _int(raw, "knownAnswerDeviation")
    repeated = (record.runs > 1 and record.stable_across_runs is True) or bool(variant_runs)
    if not repeated or deviation is None or deviation < 0:
        return "unknown"
    return "none" if deviation == 0 else "per-site"
