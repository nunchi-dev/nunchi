"""How unique one visitor's fingerprint is within its OS cohort (visitor report, ``uniqueness``).

``visitor_uniqueness`` compares a visitor with the representatives that ``select_units`` chose
(one browser instance per 30-day window, dedup layer 5):

- the cohort is the visitor's OS family (``os_family``: an env-spec family or ``other``);
- ``sample_size`` N counts the cohort's browser instances and ``matches`` k those with exactly
  the visitor's fingerprint; both leave out the visitor's own instance when it is in the dataset;
- ``one_in = (N + 1) / (k + 1)``: with the visitor added, one browser in that many shares the
  fingerprint. It is kept exact; rounding is for display;
- ``rarest_signals`` gives the same figure for every requested signal on its own, rarest first.

A missing value (``None``) is compared like any other value, as in the population metrics.
"""

from __future__ import annotations

from collections.abc import Hashable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Final

from nunchi_analysis.metrics.report import os_family
from nunchi_analysis.metrics.units import SelectedUnit

__all__ = ["VISITOR_UNIQUENESS", "VisitorUniqueness", "visitor_uniqueness"]

VISITOR_UNIQUENESS: Final = "visitor-uniqueness-v1"


@dataclass(frozen=True, slots=True)
class VisitorUniqueness:
    """The visitor report's ``uniqueness`` figures (``visitor-uniqueness-v1``)."""

    os: str
    sample_size: int
    matches: int
    one_in: float
    rarest_signals: tuple[tuple[str, float], ...] = ()

    def as_dict(self) -> dict[str, Any]:
        return {
            "algo": VISITOR_UNIQUENESS,
            "matches": self.matches,
            "oneIn": self.one_in,
            "os": self.os,
            "rarestSignals": [
                {"oneIn": value, "signal": signal} for signal, value in self.rarest_signals
            ],
            "sampleSize": self.sample_size,
        }


def visitor_uniqueness(
    visitor: Mapping[str, Hashable],
    units: Iterable[SelectedUnit],
    *,
    fingerprint: str,
    os: str | None,
    signals: Sequence[str] = (),
    exclude_unit: str | None = None,
) -> VisitorUniqueness:
    """Uniqueness of ``visitor`` (measurement name → value) among ``units`` of its OS cohort.

    ``fingerprint`` names the measurement compared as a whole (for example ``browserFP``);
    ``signals`` names the measurements ranked in ``rarest_signals`` (for example registry ids
    holding L1 hashes). ``exclude_unit`` is the visitor's own unit key, from
    ``UnitSelection.key_of(stored_id=…, session_id=…)`` (never built by hand), if it may be among
    ``units``.
    """
    cohort_os = os_family(os)
    cohort = [
        unit.observation.measurements
        for unit in units
        if unit.key != exclude_unit and os_family(unit.observation.os) == cohort_os
    ]
    size = len(cohort)

    def one_in(name: str) -> tuple[int, float]:
        value = visitor.get(name)
        matches = sum(1 for record in cohort if record.get(name) == value)
        return matches, (size + 1) / (matches + 1)

    matches, overall = one_in(fingerprint)
    ranked = sorted(
        ((name, one_in(name)[1]) for name in dict.fromkeys(signals) if name in visitor),
        key=lambda item: (-item[1], item[0]),
    )
    return VisitorUniqueness(
        os=cohort_os,
        sample_size=size,
        matches=matches,
        one_in=overall,
        rarest_signals=tuple(ranked),
    )
