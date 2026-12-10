"""Population reports: every statistic with its unit, window and sample size (dedup layer 5).

``population_report`` selects one representative per browser instance (``select_units``), splits
automation traffic off, and computes for the human population, overall and per operating system:

- uniqueness of the fingerprint over the chosen measurements (share unique, Simpson, entropy);
- single-measurement removal per measurement;
- optionally the greedy cumulative uniqueness curve and the sample-size curve.

Overall figures count uniqueness *within* each OS, which equals the population-weighted average of
the per-OS figures (Mozilla's convention). Automation traffic gets its own sample size and
uniqueness figure and never enters the human statistics.
"""

from __future__ import annotations

from collections.abc import Hashable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date
from typing import Any

from nunchi_analysis.metrics.measurements import (
    GREEDY_CURVE,
    SMR,
    CurveStep,
    SmrValue,
    cumulative_uniqueness,
    single_measurement_removal,
)
from nunchi_analysis.metrics.sampling import SUBSAMPLE, SampleSizePoint, sample_size_curve
from nunchi_analysis.metrics.uniqueness import UNIQUENESS_V2, UniquenessStats, uniqueness
from nunchi_analysis.metrics.units import (
    UNITS,
    Observation,
    SelectedUnit,
    UnitSelection,
    select_units,
)

__all__ = [
    "OS_FAMILIES",
    "OTHER_OS",
    "GroupReport",
    "PopulationReport",
    "os_family",
    "population_report",
]

OS_FAMILIES = frozenset({"windows", "macos", "linux", "android", "ios", "ipados", "chromeos"})
"""OS families of ``schemas/env-spec.schema.json``; cohorts group everything else as ``other``."""
OTHER_OS = "other"
_OS_KEY = object()  # private record key; never equal to a measurement name


@dataclass(frozen=True, slots=True)
class GroupReport:
    """Statistics of one population (all units, or one OS)."""

    sample_size: int
    uniqueness: UniquenessStats
    smr: Mapping[str, SmrValue] = field(default_factory=dict)
    curve: tuple[CurveStep, ...] = ()
    sample_sizes: tuple[SampleSizePoint, ...] = ()

    def as_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "sampleSize": self.sample_size,
            "smr": {name: value.as_dict() for name, value in sorted(self.smr.items())},
            "uniqueness": self.uniqueness.as_dict(),
        }
        if self.curve:
            out["curve"] = [step.as_dict() for step in self.curve]
        if self.sample_sizes:
            out["sampleSizeCurve"] = [point.as_dict() for point in self.sample_sizes]
        return out


@dataclass(frozen=True, slots=True)
class PopulationReport:
    """A uniqueness report over browser instances in one window."""

    selection: UnitSelection
    measurements: tuple[str, ...]
    overall: GroupReport
    by_os: Mapping[str, GroupReport]
    automation: UniquenessStats

    @property
    def unit(self) -> str:
        return self.selection.unit

    @property
    def sample_size(self) -> int:
        return len(self.selection.units)

    def as_dict(self) -> dict[str, Any]:
        return {
            "algorithms": {
                "curve": GREEDY_CURVE,
                "sampleSizeCurve": SUBSAMPLE,
                "smr": SMR,
                "uniqueness": UNIQUENESS_V2,
                "units": UNITS,
            },
            "automation": {
                "sampleSize": len(self.selection.automation_units),
                "uniqueness": self.automation.as_dict(),
            },
            "byOs": {name: group.as_dict() for name, group in sorted(self.by_os.items())},
            "measurements": list(self.measurements),
            "overall": self.overall.as_dict(),
            "sampleSize": self.sample_size,
            "selection": self.selection.as_dict(),
            "unit": self.unit,
        }


def os_family(os: str | None) -> str:
    """Cohort of an OS label: an env-spec family, or ``other``."""
    return os if os in OS_FAMILIES else OTHER_OS


def _records(units: Sequence[SelectedUnit]) -> list[Mapping[str, Hashable]]:
    return [unit.observation.measurements for unit in units]


def _fingerprints(
    records: Sequence[Mapping[str, Hashable]], measurements: Sequence[str]
) -> list[tuple[Hashable, ...]]:
    return [tuple(record.get(m) for m in measurements) for record in records]


def _value_key(value: Any) -> tuple[Any, ...]:
    """A total order over measurement values that depends on the values alone (type first, then
    value), so fingerprints of mixed types sort deterministically."""
    if value is None:
        return (0,)
    if isinstance(value, bool):
        return (1, int(value))
    if isinstance(value, (int, float)):
        return (2, value)
    if isinstance(value, str):
        return (3, value)
    if isinstance(value, (tuple, list)):
        return (4, tuple(_value_key(item) for item in value))
    if isinstance(value, (frozenset, set)):
        return (5, tuple(sorted(_value_key(item) for item in value)))
    return (6, type(value).__name__, repr(value))


def _os(unit: SelectedUnit) -> str:
    return os_family(unit.observation.os)


def _group(
    units: Sequence[SelectedUnit],
    measurements: Sequence[str],
    *,
    within_os: bool,
    curve: bool,
    max_curve_steps: int | None,
    sample_sizes: Sequence[int],
    replicates: int,
    seed: int,
) -> GroupReport:
    # Subsamples are drawn by position: order the population by its fingerprints, so the curve
    # depends on their multiset alone, not on unit names, sessions or revisits.
    def fingerprint(unit: SelectedUnit) -> tuple[Hashable, ...]:
        values = (unit.observation.measurements.get(m) for m in measurements)
        return (_os(unit) if within_os else None, *values)

    units = sorted(units, key=lambda unit: _value_key(fingerprint(unit)))
    records = _records(units)
    oses = [_os(unit) for unit in units]
    keyed: list[Mapping[Any, Hashable]] = [
        {**record, _OS_KEY: os} for record, os in zip(records, oses, strict=True)
    ]

    def within(record: Mapping[Any, Hashable]) -> Hashable:
        return record[_OS_KEY] if within_os else None

    fingerprints = [
        (os if within_os else None, *fp)
        for os, fp in zip(oses, _fingerprints(records, measurements), strict=True)
    ]
    return GroupReport(
        sample_size=len(units),
        uniqueness=uniqueness(fingerprints),
        smr=single_measurement_removal(keyed, measurements, within=within),
        curve=(
            cumulative_uniqueness(keyed, measurements, within=within, max_steps=max_curve_steps)
            if curve
            else ()
        ),
        sample_sizes=(
            sample_size_curve(
                fingerprints,
                [s for s in sample_sizes if s <= len(fingerprints)],
                replicates=replicates,
                seed=seed,
            )
            if sample_sizes and fingerprints
            else ()
        ),
    )


def population_report(
    observations: Iterable[Observation],
    measurements: Sequence[str],
    *,
    window_days: int = 30,
    to: date | None = None,
    curve: bool = False,
    max_curve_steps: int | None = None,
    sample_sizes: Sequence[int] = (),
    replicates: int = 100,
    seed: int = 0,
) -> PopulationReport:
    """Uniqueness report counting each browser instance once per window (dedup layer 5).

    ``measurements`` names the measurement keys that make up the fingerprint. Sample sizes larger
    than a population are skipped for that population.
    """
    measurements = tuple(dict.fromkeys(measurements))
    selection = select_units(observations, window_days=window_days, to=to)
    options = {
        "curve": curve,
        "max_curve_steps": max_curve_steps,
        "sample_sizes": sample_sizes,
        "replicates": replicates,
        "seed": seed,
    }
    overall = _group(selection.units, measurements, within_os=True, **options)
    by_os_units: dict[str, list[SelectedUnit]] = {}
    for unit in selection.units:
        by_os_units.setdefault(_os(unit), []).append(unit)
    by_os = {
        name: _group(units, measurements, within_os=False, **options)
        for name, units in sorted(by_os_units.items())
    }
    automation = uniqueness(
        (_os(unit), *fp)
        for unit, fp in zip(
            selection.automation_units,
            _fingerprints(_records(selection.automation_units), measurements),
            strict=True,
        )
    )
    return PopulationReport(
        selection=selection,
        measurements=measurements,
        overall=overall,
        by_os=by_os,
        automation=automation,
    )
