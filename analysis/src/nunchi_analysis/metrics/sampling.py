"""Sample-size curves: how uniqueness depends on population size (plan §5.6).

Uniqueness is overestimated on small samples (Mozilla saw it settle only above about four million
browsers), so every report shows how the statistic moves with the sample size. For each size,
``replicates`` simple random samples are drawn *without replacement* from the population (drawing
with replacement would create artificial duplicates) and the share unique and Simpson index are
summarised by their mean and a nearest-rank percentile interval.

Randomness is fully specified so results reproduce in any language and Python version: SplitMix64
seeded with ``seed``, unbiased bounded integers by rejection, and a (sparse) Fisher-Yates
selection. Replicate ``r`` of size ``n`` uses the stream seeded with
``seed + 0x9E3779B97F4A7C15 * (n * 1_000_003 + r)`` (mod 2^64), so sizes and replicates are
independent of one another and of evaluation order.
"""

from __future__ import annotations

import math
from collections.abc import Hashable, Sequence
from dataclasses import dataclass
from typing import Any, Final

from nunchi_analysis.metrics.uniqueness import uniqueness

__all__ = [
    "SUBSAMPLE",
    "SampleSizePoint",
    "SplitMix64",
    "sample_indices",
    "sample_size_curve",
]

SUBSAMPLE: Final = "subsample-splitmix64-v1"

_MASK: Final = (1 << 64) - 1
_GOLDEN: Final = 0x9E3779B97F4A7C15


class SplitMix64:
    """SplitMix64 (Steele, Lea and Flood 2014): a tiny, well-specified 64-bit generator."""

    __slots__ = ("_state",)

    def __init__(self, seed: int) -> None:
        self._state = seed & _MASK

    def next(self) -> int:
        self._state = (self._state + _GOLDEN) & _MASK
        z = self._state
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & _MASK
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & _MASK
        return z ^ (z >> 31)

    def below(self, bound: int) -> int:
        """Uniform integer in ``[0, bound)`` without modulo bias (rejection sampling)."""
        if bound <= 0:
            raise ValueError("bound must be positive")
        limit = (1 << 64) - ((1 << 64) % bound)
        while True:
            value = self.next()
            if value < limit:
                return value % bound


def sample_indices(population: int, size: int, rng: SplitMix64) -> list[int]:
    """``size`` distinct indices of ``range(population)`` by a partial Fisher-Yates shuffle.

    Equivalent to shuffling the full index list and taking its first ``size`` items, but uses
    memory proportional to ``size``.
    """
    if not 0 <= size <= population:
        raise ValueError("size must be between 0 and the population size")
    swapped: dict[int, int] = {}
    out: list[int] = []
    for i in range(size):
        j = i + rng.below(population - i)
        value_i, value_j = swapped.get(i, i), swapped.get(j, j)
        swapped[i], swapped[j] = value_j, value_i
        out.append(value_j)
    return out


def _nearest_rank(sorted_values: Sequence[float], percentile: float) -> float:
    rank = max(1, math.ceil(percentile / 100 * len(sorted_values)))
    return sorted_values[rank - 1]


@dataclass(frozen=True, slots=True)
class SampleSizePoint:
    """Share unique and Simpson index at one sample size, over ``replicates`` subsamples."""

    size: int
    replicates: int
    share_unique_mean: float
    share_unique_low: float
    share_unique_high: float
    simpson_mean: float | None

    def as_dict(self) -> dict[str, Any]:
        return {
            "replicates": self.replicates,
            "shareUniqueHigh": self.share_unique_high,
            "shareUniqueLow": self.share_unique_low,
            "shareUniqueMean": self.share_unique_mean,
            "simpsonMean": self.simpson_mean,
            "size": self.size,
        }


def sample_size_curve(
    values: Sequence[Hashable],
    sizes: Sequence[int],
    *,
    replicates: int = 100,
    seed: int = 0,
    confidence: float = 0.95,
) -> tuple[SampleSizePoint, ...]:
    """Uniqueness of random subsamples of ``values`` at each size in ``sizes`` (ascending).

    The full population (size ``len(values)``) has a single possible sample and is reported with
    one replicate. Sizes larger than the population are rejected.
    """
    if replicates < 1:
        raise ValueError("replicates must be at least 1")
    if not 0 < confidence < 1:
        raise ValueError("confidence must be between 0 and 1")
    population = len(values)
    points: list[SampleSizePoint] = []
    for size in sorted(set(sizes)):
        if not 1 <= size <= population:
            raise ValueError(f"sample size {size} is outside 1..{population}")
        runs = 1 if size == population else replicates
        shares: list[float] = []
        simpsons: list[float] = []
        for replicate in range(runs):
            rng = SplitMix64(seed + _GOLDEN * (size * 1_000_003 + replicate))
            stats = uniqueness(values[i] for i in sample_indices(population, size, rng))
            assert stats.share_unique is not None
            shares.append(stats.share_unique)
            if stats.simpson is not None:
                simpsons.append(stats.simpson)
        ordered = sorted(shares)
        tail = (1 - confidence) / 2 * 100
        points.append(
            SampleSizePoint(
                size=size,
                replicates=runs,
                share_unique_mean=math.fsum(shares) / runs,
                share_unique_low=_nearest_rank(ordered, tail),
                share_unique_high=_nearest_rank(ordered, 100 - tail),
                simpson_mean=math.fsum(simpsons) / len(simpsons) if simpsons else None,
            )
        )
    return tuple(points)
