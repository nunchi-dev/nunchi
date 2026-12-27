"""Derived values that the registry declares per signal (``derived:`` entries).

Each derivation is a pure function of one raw record, registered under its algorithm id and the
signal it derives (``sha256-v1`` derives two signals). A derivation that reads blobs also gets
the bundle's blobs by SHA-256. Network adapters (``ja3-v1``, ``ja4-v1``, …) are computed by the
capture server, not here. ``audio-cpu-class-v1`` needs reference values per CPU class from lab
fixtures and is not implemented.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Final

from nunchi_analysis.canonical import canonical_bytes, sha256_hex
from nunchi_analysis.contract import SignalResult
from nunchi_analysis.evidence import BundleFormatError
from nunchi_analysis.versioning import UnknownAlgorithmError

__all__ = [
    "Blobs",
    "Derivation",
    "compute_derivation",
    "derivation_algos",
    "get_derivation",
    "reads_blobs",
]

Blobs = Mapping[str, bytes]
"""Blob bytes by SHA-256 in lowercase hex, as ``adapters.evidence.load_blobs`` gives them."""

DeriveFn = Callable[[SignalResult, Blobs], Any]


@dataclass(frozen=True, slots=True)
class Derivation:
    """``algo`` computes the registry value ``name`` of ``signal_id`` from one record, and from
    the blobs the record names when ``reads_blobs``."""

    algo: str
    signal_id: str
    name: str
    fn: DeriveFn = field(compare=False, repr=False)
    reads_blobs: bool = False


_DERIVATIONS: dict[tuple[str, str], Derivation] = {}


def _register(
    algo: str, signal_id: str, name: str, *, reads_blobs: bool = False
) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    def decorate(fn: Callable[..., Any]) -> Callable[..., Any]:
        if (algo, signal_id) in _DERIVATIONS:
            raise ValueError(f"derivation {algo} of {signal_id} is already registered")
        call: DeriveFn = fn if reads_blobs else (lambda record, _blobs: fn(record))
        _DERIVATIONS[algo, signal_id] = Derivation(
            algo=algo, signal_id=signal_id, name=name, fn=call, reads_blobs=reads_blobs
        )
        return fn

    return decorate


def get_derivation(algo: str, signal_id: str | None = None) -> Derivation:
    """The derivation ``algo`` of ``signal_id``. Without a signal, the one signal ``algo``
    derives; an id registered for several signals (``sha256-v1``) needs ``signal_id``."""
    found = [d for (a, s), d in _DERIVATIONS.items() if a == algo and signal_id in (None, s)]
    if len(found) == 1:
        return found[0]
    if not any(a == algo for a, _ in _DERIVATIONS):
        raise UnknownAlgorithmError(f"unknown derivation {algo!r}")
    if signal_id is None:
        raise ValueError(f"{algo} derives several signals; name one")
    derives = sorted(s for a, s in _DERIVATIONS if a == algo)
    raise ValueError(f"{algo} derives {', '.join(derives)}, not {signal_id}")


def derivation_algos() -> tuple[str, ...]:
    return tuple(sorted({algo for algo, _ in _DERIVATIONS}))


def compute_derivation(algo: str, record: SignalResult, *, blobs: Blobs | None = None) -> Any:
    """Run a derivation on a record of its signal; ``None`` when the record has no raw value.
    ``blobs`` are the bundle's blobs, which only a derivation that ``reads_blobs`` reads; a blob
    that is not there is a missing input."""
    derivation = get_derivation(algo, record.id)
    if not record.ok:
        return None
    return derivation.fn(record, blobs if blobs is not None else {})


def reads_blobs(algo: str, signal_id: str) -> bool:
    """Whether the derivation ``algo`` of ``signal_id`` reads blobs."""
    return get_derivation(algo, signal_id).reads_blobs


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


_SHA256: Final = re.compile(r"[0-9a-fA-F]{64}")


class _BlobHashes:
    """SHA-256 of the blobs one record names, each blob checked once however often it is named."""

    def __init__(self, record: SignalResult, blobs: Blobs) -> None:
        self._refs = {ref.lower() for ref in record.blob_refs if isinstance(ref, str)}
        self._blobs = blobs
        self._seen: dict[str, str | None] = {}

    def __call__(self, claimed: Any) -> str | None:
        """The SHA-256 a raw field names when the bundle holds a blob with those bytes. ``None``
        when the field holds no SHA-256, the record does not list it in ``blobRefs`` (a record
        cannot vouch for another record's blob), the bundle has no blob by that hash, or the
        stored bytes do not hash to it (a damaged blob spoils its own value only)."""
        if not isinstance(claimed, str) or _SHA256.fullmatch(claimed) is None:
            return None
        digest = claimed.lower()
        if digest not in self._refs:
            return None
        if digest not in self._seen:
            self._seen[digest] = _stored_sha256(self._blobs, digest)
        return self._seen[digest]


def _stored_sha256(blobs: Blobs, digest: str) -> str | None:
    """``digest`` when ``blobs`` holds bytes that hash to it, else ``None``. A blob store that
    checks each blob against its name when reading it (``checks_digests``, as a bundle's
    ``BlobFiles`` does) raises ``BundleFormatError`` for a damaged one and is not hashed twice."""
    try:
        data = blobs.get(digest)
    except BundleFormatError:
        return None
    if data is None:
        return None
    if getattr(blobs, "checks_digests", False):
        return digest
    return digest if sha256_hex(data) == digest else None


@_register("sha256-v1", "audio.offline.compressor", "pcmSha256", reads_blobs=True)
def _pcm_sha256(record: SignalResult, blobs: Blobs) -> Any:
    """SHA-256 of the stored ``pcm`` blob, lowercase hex: the client's ``pcmSha256`` checked
    against the samples the bundle holds. ``null`` when there is no such blob."""
    raw = record.raw
    if not isinstance(raw, Mapping):
        return None
    return _BlobHashes(record, blobs)(raw.get("pcmSha256"))


@_register("sha256-v1", "render.canvas2d", "variantHashes", reads_blobs=True)
def _variant_hashes(record: SignalResult, blobs: Blobs) -> Any:
    """SHA-256 of the stored ``png`` and ``rgba`` blobs of each variant, in the order of
    ``variants``: ``{name, run, png, rgba}``, with ``run`` only for a repeated variant and a hash
    ``null`` when the variant names no such blob or the bundle has none. ``null`` when ``variants``
    is not a list; entries without a string ``name`` are left out."""
    raw = record.raw
    variants = raw.get("variants") if isinstance(raw, Mapping) else None
    if not isinstance(variants, list):
        return None
    hashes = _BlobHashes(record, blobs)
    out: list[dict[str, Any]] = []
    for item in variants:
        if not isinstance(item, Mapping) or not isinstance(item.get("name"), str):
            continue
        entry: dict[str, Any] = {"name": item["name"]}
        run = item.get("run")
        if isinstance(run, int) and not isinstance(run, bool):
            entry["run"] = run
        entry["png"] = hashes(item.get("pngSha256"))
        entry["rgba"] = hashes(item.get("rgbaSha256"))
        out.append(entry)
    return out
