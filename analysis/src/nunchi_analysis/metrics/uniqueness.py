"""Population uniqueness of one fingerprint (plan §5.6, analysis/docs/metrics.md).

Inputs are the fingerprint values of a population, one value per counting unit. Values must be
hashable; ``None`` is an ordinary value (every unit that lacks the measurement shares it).
"""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Hashable, Iterable
from dataclasses import dataclass
from decimal import Context, Decimal, localcontext
from typing import Any, Final

from nunchi_analysis.versioning import UnknownAlgorithmError

__all__ = [
    "UNIQUENESS",
    "UNIQUENESS_V2",
    "UniquenessStats",
    "cohort_size_histogram",
    "shannon_entropy",
    "share_unique",
    "simpson_index",
    "surprisal",
    "uniqueness",
]

UNIQUENESS: Final = "uniqueness-v1"
"""Share unique, unbiased Simpson index and Shannon entropy as defined below, the entropy with the
host's logarithms, added up as Python does: the last digit differs between hosts, and between
Python 3.11 and 3.12."""

UNIQUENESS_V2: Final = "uniqueness-v2"
"""The same statistics, with the entropy rounded once, from decimal logarithms (below): the same
digits on every host and Python version."""

_DECIMAL: Final = Context(prec=40)


def _entropy_v1(sizes: list[int]) -> tuple[float, float | None]:
    """Shannon entropy in bits of cohorts of these sizes, and its share of the maximum."""
    total = sum(sizes)
    bits = -sum((n / total) * math.log2(n / total) for n in sorted(sizes)) if total else 0.0
    return bits, bits / math.log2(total) if total >= 2 else None


def _entropy_v2(sizes: list[int]) -> tuple[float, float | None]:
    """The same, from ``decimal``, whose arithmetic and logarithms are specified to the digit."""
    total = sum(sizes)
    if total < 2:
        return 0.0, None
    with localcontext(_DECIMAL):
        maximum = Decimal(total).ln()
        nats = Decimal(0)
        for size, times in sorted(Counter(sizes).items()):
            nats += times * size * (maximum - Decimal(size).ln())
        nats /= total
        return float(nats / Decimal(2).ln()), float(nats / maximum)


_ENTROPY: Final = {UNIQUENESS: _entropy_v1, UNIQUENESS_V2: _entropy_v2}


def _entropy(algo: str, sizes: Iterable[int]) -> tuple[float, float | None]:
    if algo not in _ENTROPY:
        raise UnknownAlgorithmError(f"unknown uniqueness statistics {algo!r}")
    return _ENTROPY[algo](list(sizes))


def _counts(values: Iterable[Hashable]) -> Counter[Hashable]:
    return Counter(values)


def share_unique(values: Iterable[Hashable]) -> float | None:
    """Fraction of units whose value no other unit has; ``None`` for an empty population."""
    counts = _counts(values)
    total = sum(counts.values())
    if total == 0:
        return None
    return sum(1 for n in counts.values() if n == 1) / total


def simpson_index(values: Iterable[Hashable]) -> float | None:
    """Probability that two *distinct* units drawn at random share a value.

    Unbiased estimator ``D = sum(n_i * (n_i - 1)) / (N * (N - 1))`` over cohorts of size
    ``n_i`` in a population of ``N``. ``None`` when ``N < 2``. ``1 / D`` reads as "one in X".
    """
    counts = _counts(values)
    total = sum(counts.values())
    if total < 2:
        return None
    return sum(n * (n - 1) for n in counts.values()) / (total * (total - 1))


def shannon_entropy(values: Iterable[Hashable], algo: str = UNIQUENESS_V2) -> float:
    """``H = -sum(p_i * log2(p_i))`` in bits with ``p_i = n_i / N`` (0 for an empty population)."""
    return _entropy(algo, _counts(values).values())[0]


def surprisal(values: Iterable[Hashable]) -> list[float]:
    """Per-unit surprisal ``-log2(n_f / N)`` in bits, in input order."""
    items = list(values)
    counts = _counts(items)
    total = len(items)
    return [-math.log2(counts[item] / total) for item in items]


def cohort_size_histogram(values: Iterable[Hashable]) -> dict[int, int]:
    """``{cohort size: number of cohorts of that size}``, ascending by size."""
    sizes = Counter(_counts(values).values())
    return dict(sorted(sizes.items()))


@dataclass(frozen=True, slots=True)
class UniquenessStats:
    """Uniqueness of one fingerprint over ``sample_size`` units (see analysis/docs/metrics.md)."""

    sample_size: int
    distinct: int
    unique: int
    share_unique: float | None
    simpson: float | None
    entropy_bits: float
    normalized_entropy: float | None
    cohorts: tuple[tuple[int, int], ...]
    algo: str = UNIQUENESS_V2

    @property
    def simpson_one_in(self) -> float | None:
        """``1 / simpson``: a random *pair* of units shares the fingerprint once in this many
        pairs. Not the per-visitor "1 in N" of ``visitor_uniqueness``."""
        if not self.simpson:
            return None
        return 1 / self.simpson

    def as_dict(self) -> dict[str, Any]:
        return {
            "algo": self.algo,
            "cohorts": [list(item) for item in self.cohorts],
            "distinct": self.distinct,
            "entropyBits": self.entropy_bits,
            "normalizedEntropy": self.normalized_entropy,
            "sampleSize": self.sample_size,
            "shareUnique": self.share_unique,
            "simpson": self.simpson,
            "simpsonOneIn": self.simpson_one_in,
            "unique": self.unique,
        }


def uniqueness(values: Iterable[Hashable], algo: str = UNIQUENESS_V2) -> UniquenessStats:
    """All uniqueness statistics of one fingerprint in a single pass over ``values``."""
    counts = _counts(values)
    total = sum(counts.values())
    unique = sum(1 for n in counts.values() if n == 1)
    entropy, normalized = _entropy(algo, counts.values())
    return UniquenessStats(
        sample_size=total,
        distinct=len(counts),
        unique=unique,
        share_unique=unique / total if total else None,
        simpson=(
            sum(n * (n - 1) for n in counts.values()) / (total * (total - 1))
            if total >= 2
            else None
        ),
        entropy_bits=entropy,
        normalized_entropy=normalized,
        cohorts=tuple(sorted(Counter(counts.values()).items())),
        algo=algo,
    )
