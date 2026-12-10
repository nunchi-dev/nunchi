"""Versioned normalizers and the records they produce."""

from __future__ import annotations

import math
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Final

from nunchi_analysis.contract import SIGNALS, SignalResult
from nunchi_analysis.evidence import Evidence, merged
from nunchi_analysis.versioning import AlgorithmId, UnknownAlgorithmError, get_suite

__all__ = [
    "GENERIC_NORMALIZER",
    "NormalizeFn",
    "NormalizedEvidence",
    "NormalizedSignal",
    "Normalizer",
    "get_normalizer",
    "normalize_evidence",
    "normalize_raw",
    "normalize_result",
    "normalizer_algos",
    "register",
    "to_json_value",
]

GENERIC_NORMALIZER: Final = "norm-generic-v1"

NormalizeFn = Callable[[Mapping[str, Any]], dict[str, Any]]
"""Maps a raw object to normalized fields. Must be pure: same input, same output, no I/O."""


def to_json_value(value: Any) -> Any:
    """Deep copy of a JSON value with tuples turned into lists; rejects anything else."""
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"non-finite number {value!r} in a raw value")
        return value
    if isinstance(value, Mapping):
        out: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise TypeError(f"object keys must be strings, got {type(key).__name__}")
            out[key] = to_json_value(item)
        return out
    if isinstance(value, (list, tuple)):
        return [to_json_value(item) for item in value]
    raise TypeError(f"{type(value).__name__} is not a JSON value")


@dataclass(frozen=True, slots=True)
class NormalizedSignal:
    """Normalized view of one raw record.

    ``fields`` holds every normalized field. Fields named in ``aux`` (original orders, volatile
    values such as window sizes or battery level, parsed helpers) stay available to rules,
    matching and adapters but are left out of every fingerprint hash; ``hashed`` is the rest.
    """

    signal_id: str
    ctx: str
    v: int
    algo: str
    fields: Mapping[str, Any] = field(hash=False)
    aux: frozenset[str] = frozenset()

    def __post_init__(self) -> None:
        object.__setattr__(self, "fields", MappingProxyType(dict(self.fields)))
        object.__setattr__(self, "aux", frozenset(self.aux) & frozenset(self.fields))

    @property
    def hashed(self) -> dict[str, Any]:
        return {name: value for name, value in self.fields.items() if name not in self.aux}

    def get(self, name: str, default: Any = None) -> Any:
        return self.fields.get(name, default)


@dataclass(frozen=True, slots=True)
class Normalizer:
    """A registered normalization function.

    ``raw_versions`` lists the registry versions (``SignalResult.v``) whose raw shape the
    function understands; records with another version fall back to ``norm-generic-v1``.
    ``aux`` names output fields excluded from hashes. A normalizer that sets ``hashed`` hashes
    those fields only and every other output field is aux, so that a member a capture adds later
    is never hashed by accident (server records use it).
    """

    signal_id: str
    version: int
    fn: NormalizeFn = field(compare=False, repr=False)
    raw_versions: frozenset[int] = frozenset({1})
    aux: frozenset[str] = frozenset()
    hashed: frozenset[str] | None = None

    @property
    def algo(self) -> str:
        if self.signal_id == "*":
            return f"norm-generic-v{self.version}"
        return f"norm-{self.signal_id}-v{self.version}"

    def accepts(self, v: int) -> bool:
        return self.signal_id == "*" or v in self.raw_versions

    def __call__(self, signal_id: str, raw: Any, *, v: int, ctx: str) -> NormalizedSignal:
        if self.signal_id not in ("*", signal_id):
            raise ValueError(f"{self.algo} cannot normalize {signal_id!r}")
        source = to_json_value(raw)
        structured = isinstance(source, dict)
        fields = to_json_value(self.fn(source)) if structured else {"value": source}
        if not structured:
            aux: frozenset[str] = frozenset()
        elif self.hashed is not None:
            aux = frozenset(fields) - self.hashed
        else:
            aux = self.aux
        return NormalizedSignal(
            signal_id=signal_id, ctx=ctx, v=v, algo=self.algo, fields=fields, aux=aux
        )


_NORMALIZERS: dict[str, Normalizer] = {}


def register(
    signal_id: str,
    version: int,
    *,
    raw_versions: tuple[int, ...] = (1,),
    aux: tuple[str, ...] = (),
    hashed: tuple[str, ...] | None = None,
) -> Callable[[NormalizeFn], NormalizeFn]:
    """Decorator registering a normalizer. Ids must be unique and never re-registered. A
    normalizer declares the fields it leaves out of hashes (``aux``) or the only fields it hashes
    (``hashed``), not both."""
    if signal_id != "*" and signal_id not in SIGNALS:
        raise ValueError(f"unknown signal id {signal_id!r}")
    if aux and hashed is not None:
        raise ValueError("a normalizer declares either aux or hashed fields, not both")

    def decorate(fn: NormalizeFn) -> NormalizeFn:
        normalizer = Normalizer(
            signal_id=signal_id,
            version=version,
            fn=fn,
            raw_versions=frozenset(raw_versions),
            aux=frozenset(aux),
            hashed=None if hashed is None else frozenset(hashed),
        )
        AlgorithmId.parse(normalizer.algo)
        if normalizer.algo in _NORMALIZERS:
            raise ValueError(f"normalizer {normalizer.algo} is already registered")
        _NORMALIZERS[normalizer.algo] = normalizer
        return fn

    return decorate


@register("*", 1)
def _generic(raw: Mapping[str, Any]) -> dict[str, Any]:
    """``norm-generic-v1``: the raw object as is; canonical JSON fixes key order and numbers."""
    return dict(raw)


def get_normalizer(algo: str) -> Normalizer:
    try:
        return _NORMALIZERS[algo]
    except KeyError:
        raise UnknownAlgorithmError(f"unknown normalizer {algo!r}") from None


def normalizer_algos() -> tuple[str, ...]:
    """Every registered normalizer id, sorted."""
    return tuple(sorted(_NORMALIZERS))


def _latest_for(signal_id: str) -> str:
    candidates = [n for n in _NORMALIZERS.values() if n.signal_id == signal_id]
    if not candidates:
        return GENERIC_NORMALIZER
    return max(candidates, key=lambda n: n.version).algo


def normalize_raw(
    signal_id: str,
    raw: Any,
    *,
    v: int = 1,
    ctx: str = "window",
    algo: str | None = None,
) -> NormalizedSignal:
    """Normalize one raw value.

    ``algo`` selects a normalizer id; by default the newest one registered for the signal. A
    normalizer that does not understand raw version ``v`` falls back to ``norm-generic-v1``.
    """
    if signal_id not in SIGNALS:
        raise ValueError(f"unknown signal id {signal_id!r}")
    normalizer = get_normalizer(algo or _latest_for(signal_id))
    if not normalizer.accepts(v):
        normalizer = get_normalizer(GENERIC_NORMALIZER)
    return normalizer(signal_id, raw, v=v, ctx=ctx)


def normalize_result(result: SignalResult, *, algo: str | None = None) -> NormalizedSignal | None:
    """Normalize a collector record; ``None`` when the collector failed (``ok`` is false)."""
    if not result.ok:
        return None
    return normalize_raw(result.id, result.raw, v=result.v, ctx=result.ctx, algo=algo)


@dataclass(frozen=True, slots=True)
class NormalizedEvidence:
    """Normalized records of one session: ``signal id → ctx → NormalizedSignal``."""

    evidence: Evidence = field(compare=False, repr=False)
    suite: str
    signals: Mapping[str, Mapping[str, NormalizedSignal]]

    def __iter__(self) -> Iterator[str]:
        return iter(self.signals)

    def records(self, signal_id: str) -> Mapping[str, NormalizedSignal]:
        return self.signals.get(signal_id, MappingProxyType({}))

    def primary(self, signal_id: str) -> NormalizedSignal | None:
        """Normalized form of ``Evidence.primary`` (``None`` when it failed or is absent)."""
        for ctx in self.evidence.records(signal_id):
            return self.records(signal_id).get(ctx)
        return None


def normalize_evidence(evidence: Evidence, *, suite: str | None = None) -> NormalizedEvidence:
    """Normalize every successful record of a session with the suite's normalizers, after the
    suite's merge rules."""
    chosen = get_suite(suite)
    evidence = merged(evidence, chosen.merge)
    out: dict[str, Mapping[str, NormalizedSignal]] = {}
    for signal_id in evidence.signal_ids():
        by_ctx: dict[str, NormalizedSignal] = {}
        for ctx, record in evidence.records(signal_id).items():
            if not record.ok:
                continue
            by_ctx[ctx] = normalize_raw(
                signal_id,
                record.raw,
                v=record.v,
                ctx=ctx,
                algo=chosen.normalizer_for(signal_id),
            )
        if by_ctx:
            out[signal_id] = MappingProxyType(by_ctx)
    return NormalizedEvidence(evidence=evidence, suite=chosen.name, signals=MappingProxyType(out))
