"""Derived values that the registry declares per signal (``derived:`` entries).

Each derivation is a pure function of one raw record, registered under its algorithm id. Network
adapters (``ja3-v1``, ``ja4-v1``, …) are computed by the capture server, not here. Derivations
that need inputs the bundle cannot yet provide (blob contents for ``sha256-v1``, reference values
for ``audio-cpu-class-v1``) are not implemented; see docs/proposals/W5-contract.md.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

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


def _int(raw: Mapping[str, Any], name: str) -> int | None:
    value = raw.get(name)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not value.is_integer():
        return None
    return int(value)


@_register("screen-insets-v1", "env.screen", "taskbarInsets")
def _taskbar_insets(record: SignalResult) -> Any:
    """Screen area outside the available area per edge: ``{top, right, bottom, left}`` in CSS
    px. An edge whose inputs are missing (``availLeft``/``availTop`` are not in every browser)
    is ``null``."""
    raw = record.raw
    if not isinstance(raw, Mapping):
        return None
    width, height = _int(raw, "width"), _int(raw, "height")
    avail_w, avail_h = _int(raw, "availWidth"), _int(raw, "availHeight")
    left, top = _int(raw, "availLeft"), _int(raw, "availTop")
    right = width - left - avail_w if None not in (width, left, avail_w) else None
    bottom = height - top - avail_h if None not in (height, top, avail_h) else None
    return {"bottom": bottom, "left": left, "right": right, "top": top}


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
    one variant such as ThumbmarkJS's three), ``per-site`` when the same scene differs in another
    eTLD+1, ``none`` when repeated renders agree and the known-answer pattern is exact,
    ``unknown`` otherwise (noise of undetermined scope, or too little evidence)."""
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
    if raw.get("crossSiteDiffers") is True:
        return "per-site"
    deviation = _int(raw, "knownAnswerDeviation")
    repeated = (record.runs > 1 and record.stable_across_runs is True) or bool(variant_runs)
    if deviation == 0 and repeated:
        return "none"
    return "unknown"
