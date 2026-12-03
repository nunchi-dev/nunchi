"""Uniqueness of measurement sets: SMR and greedy cumulative curves (Mozilla CCS 2026).

A *record* maps measurement names to hashable values (one record per counting unit). The
fingerprint of a measurement set is the tuple of a record's values for those measurements; a
missing measurement is the value ``None``, shared by every record that lacks it.

Computation is exact: each measurement is factorized to integer codes and partitions are refined
one measurement at a time, so every candidate costs one pass over the records.
"""

from __future__ import annotations

from array import array
from collections.abc import Callable, Hashable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final

__all__ = [
    "GREEDY_CURVE",
    "SMR",
    "CurveStep",
    "SmrValue",
    "cumulative_uniqueness",
    "single_measurement_removal",
    "unique_count",
]

SMR: Final = "smr-v1"
GREEDY_CURVE: Final = "greedy-curve-v1"

Record = Mapping[str, Hashable]
GroupFn = Callable[[int], Hashable]


def _codes(records: Sequence[Record], measurement: str) -> list[int]:
    table: dict[Hashable, int] = {}
    return [table.setdefault(record.get(measurement), len(table)) for record in records]


def _refine(classes: Sequence[int], codes: Sequence[int]) -> list[int]:
    table: dict[tuple[int, int], int] = {}
    return [table.setdefault(pair, len(table)) for pair in zip(classes, codes, strict=True)]


def _initial(records: Sequence[Record], within: Callable[[Record], Hashable] | None) -> list[int]:
    if within is None:
        return [0] * len(records)
    table: dict[Hashable, int] = {}
    return [table.setdefault(within(record), len(table)) for record in records]


def _unique_mask(classes: Sequence[int]) -> list[bool]:
    counts: dict[int, int] = {}
    for value in classes:
        counts[value] = counts.get(value, 0) + 1
    return [counts[value] == 1 for value in classes]


def unique_count(
    records: Sequence[Record],
    measurements: Sequence[str],
    *,
    within: Callable[[Record], Hashable] | None = None,
) -> int:
    """Records whose fingerprint over ``measurements`` no other record has (in their group)."""
    classes = _initial(records, within)
    for measurement in measurements:
        classes = _refine(classes, _codes(records, measurement))
    return sum(_unique_mask(classes))


@dataclass(frozen=True, slots=True)
class SmrValue:
    """Single-measurement removal of ``measurement``.

    ``unique_before`` records are unique with every measurement; ``lost`` of them stop being
    unique when ``measurement`` is removed. ``smr = lost / unique_before`` (``None`` when no
    record is unique).
    """

    measurement: str
    unique_before: int
    lost: int

    @property
    def smr(self) -> float | None:
        return self.lost / self.unique_before if self.unique_before else None

    def as_dict(self) -> dict[str, Any]:
        return {"lost": self.lost, "smr": self.smr, "uniqueBefore": self.unique_before}


def single_measurement_removal(
    records: Sequence[Record],
    measurements: Sequence[str],
    *,
    within: Callable[[Record], Hashable] | None = None,
) -> dict[str, SmrValue]:
    """SMR of every measurement (``smr-v1``): the share of unique records that are no longer
    unique once that one measurement is left out of the fingerprint.

    Uses prefix and suffix partitions, so the cost is linear in records times measurements.
    """
    measurements = list(dict.fromkeys(measurements))
    count = len(measurements)
    codes = [_codes(records, m) for m in measurements]
    # prefix[i] partitions measurements[:i] (inside the groups), suffix[i] measurements[i:].
    # Compact arrays keep memory at 16 bytes per record and measurement.
    prefix = [array("q", _initial(records, within))]
    for column in codes:
        prefix.append(array("q", _refine(prefix[-1], column)))
    suffix = [array("q", [0] * len(records))]
    for column in reversed(codes):
        suffix.append(array("q", _refine(suffix[-1], column)))
    suffix.reverse()
    full_unique = _unique_mask(prefix[count])
    unique_before = sum(full_unique)
    out: dict[str, SmrValue] = {}
    for index, measurement in enumerate(measurements):
        without = _refine(prefix[index], suffix[index + 1])
        still_unique = _unique_mask(without)
        lost = sum(1 for was, now in zip(full_unique, still_unique, strict=True) if was and not now)
        out[measurement] = SmrValue(measurement=measurement, unique_before=unique_before, lost=lost)
    return out


@dataclass(frozen=True, slots=True)
class CurveStep:
    """Step ``rank`` of the greedy curve: ``measurement`` was added; ``unique`` records are now
    unique, ``newly_unique`` of them because of this step."""

    rank: int
    measurement: str
    unique: int
    newly_unique: int
    share_unique: float

    def as_dict(self) -> dict[str, Any]:
        return {
            "measurement": self.measurement,
            "newlyUnique": self.newly_unique,
            "rank": self.rank,
            "shareUnique": self.share_unique,
            "unique": self.unique,
        }


def cumulative_uniqueness(
    records: Sequence[Record],
    measurements: Sequence[str],
    *,
    within: Callable[[Record], Hashable] | None = None,
    max_steps: int | None = None,
) -> tuple[CurveStep, ...]:
    """Greedy cumulative uniqueness curve (``greedy-curve-v1``, Mozilla's ranking).

    Rank 1 is the measurement that alone makes the most records unique; each later rank adds the
    measurement that makes the most additional records unique. Ties go to the measurement listed
    first. With ``within`` (for example the OS) uniqueness is counted inside each group, which
    equals the population-weighted average of per-group shares. Records that are already unique
    stay unique, so only the others are refined at each step.
    """
    total = len(records)
    remaining = list(dict.fromkeys(measurements))
    if total == 0 or not remaining:
        return ()
    codes = {m: _codes(records, m) for m in remaining}
    classes = _initial(records, within)
    active = [i for i, unique in enumerate(_unique_mask(classes)) if not unique]
    unique_so_far = total - len(active)
    steps: list[CurveStep] = []
    limit = len(remaining) if max_steps is None else min(max_steps, len(remaining))
    while len(steps) < limit:
        best: tuple[int, str, list[int]] | None = None
        for measurement in remaining:
            column = codes[measurement]
            refined = _refine([classes[i] for i in active], [column[i] for i in active])
            gained = sum(_unique_mask(refined))
            if best is None or gained > best[0]:
                best = (gained, measurement, refined)
        assert best is not None
        gained, measurement, refined = best
        remaining.remove(measurement)
        for position, i in enumerate(active):
            classes[i] = refined[position]
        mask = _unique_mask(refined)
        active = [i for position, i in enumerate(active) if not mask[position]]
        unique_so_far += gained
        steps.append(
            CurveStep(
                rank=len(steps) + 1,
                measurement=measurement,
                unique=unique_so_far,
                newly_unique=gained,
                share_unique=unique_so_far / total,
            )
        )
    return tuple(steps)
