"""The browser instances of the dataset in one window, and what is counted over them.

The method is the one of ``nunchi_analysis.metrics`` (analysis/docs/metrics.md): ``select_units``
picks one observation per browser instance, and ``uniqueness`` and
``single_measurement_removal`` do the arithmetic. Only a visitor's comparison is counted another
way than in ``visitor_uniqueness``, whose pass over a whole cohort for each signal would take too
long for every visitor: from one table of counts per cohort and signal. The tests hold the two
to the same figures.

A session takes 16 bytes per value here, so a dataset of 100,000 sessions takes some 150 MB.
"""

from __future__ import annotations

import hashlib
import json
from collections import Counter
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date
from typing import Any, Final

from nunchi_analysis.metrics import (
    Observation,
    UniquenessStats,
    os_family,
    select_units,
    uniqueness,
)
from nunchi_analysis.rules import RULE_SETS
from nunchi_analysis.versioning import LATEST_SUITE, get_suite
from nunchi_analysis.worker.result import FINGERPRINTS, PARTS_OF, RECORDED_SIGNALS, Record

__all__ = [
    "FAILED",
    "LAYOUT",
    "MIN_COUNT",
    "MISSING",
    "RULES",
    "WINDOW_DAYS",
    "Population",
    "Row",
    "fingerprint_column",
    "packed",
    "part_column",
    "signal_column",
]

WINDOW_DAYS: Final = 30
MIN_COUNT: Final = 10
"""The k-anonymity threshold of the report statistics. A visitor's uniqueness keeps to it as well
(docs/specs/visitor-report.md): against fewer browsers than this, "one in two" would tell the
visitor what the other one is."""

MISSING: Final = bytes(16)
FAILED: Final = b"\xff" * 16
"""What a row holds for a signal whose collector failed, and for one that was not collected."""


def signal_column(signal_id: str) -> str:
    return f"signal {signal_id}"


def fingerprint_column(fingerprint: str) -> str:
    return f"fingerprint {fingerprint}"


def part_column(fingerprint: str, signal_id: str) -> str:
    return f"part {fingerprint} {signal_id}"


_COLUMNS: Final[Mapping[str, int]] = {
    name: index
    for index, name in enumerate(
        [
            *(signal_column(signal_id) for signal_id in RECORDED_SIGNALS),
            *(fingerprint_column(name) for name in FINGERPRINTS),
            *(part_column(name, signal) for name in FINGERPRINTS for signal in PARTS_OF[name]),
        ]
    )
}

RULES: Final = tuple(RULE_SETS[get_suite(LATEST_SUITE).rules or ""])
_STATUS: Final = {"skipped": 0, "pass": 1, "hit": 2}
_STATUS_NAMES: Final = {value: name for name, value in _STATUS.items()}

LAYOUT: Final = hashlib.sha256(
    json.dumps([1, LATEST_SUITE, list(_COLUMNS), [rule.algo for rule in RULES]]).encode()
).hexdigest()
"""Names what a row holds: rows that another version of the package wrote are not comparable."""


@dataclass(frozen=True, slots=True)
class Row:
    """A contributed session: when, whose and what it was observed to be."""

    observation: Observation = field(repr=False)
    values: bytes = field(repr=False)
    rules: bytes = field(repr=False)

    def value(self, column: str) -> bytes:
        start = _COLUMNS[column] * 16
        return self.values[start : start + 16]

    def status(self, rule_index: int) -> str:
        return _STATUS_NAMES[self.rules[rule_index]]


def _columns_of(record: Record) -> dict[str, bytes]:
    """The columns a record has a value for."""
    found: dict[str, bytes] = {}
    for signal_id, value in record.signals.items():
        found[signal_column(signal_id)] = FAILED if value is None else bytes.fromhex(value)
    for name in FINGERPRINTS:
        value = record.fingerprints.get(name)
        if value is not None:
            found[fingerprint_column(name)] = bytes.fromhex(value)
        for signal_id, part in record.parts.get(name, {}).items():
            if part is not None:
                found[part_column(name, signal_id)] = bytes.fromhex(part)
    return found


def packed(record: Record) -> tuple[bytes, bytes]:
    """A record's values and rule statuses, as a row holds them."""
    found = _columns_of(record)
    values = b"".join(found.get(name, MISSING) for name in _COLUMNS)
    rules = bytes(_STATUS.get(record.rules.get(rule.id, "skipped"), 0) for rule in RULES)
    return values, rules


class Population:
    """The browser instances of the window that ends with the UTC date ``to``."""

    def __init__(self, rows: Iterable[Row], to: date) -> None:
        by_session = {row.observation.session_id: row for row in rows}
        self.selection = select_units(
            [row.observation for row in by_session.values()], window_days=WINDOW_DAYS, to=to
        )
        self.cohorts: dict[str, list[Row]] = {}
        """Per OS family, the observation that stands for each browser instance."""
        self._units: dict[str, Row] = {}
        for unit in self.selection.units:
            row = self._units[unit.key] = by_session[unit.observation.session_id]
            self.cohorts.setdefault(os_family(row.observation.os), []).append(row)
        self._counts: dict[tuple[str, str], Counter[bytes]] = {}
        self._figures: list[dict[str, Any]] | None = None

    @property
    def window(self) -> dict[str, Any]:
        return {
            "days": self.selection.window_days,
            "from": self.selection.window_from.isoformat(),
            "to": self.selection.window_to.isoformat(),
        }

    def _count(self, os: str, column: str) -> Counter[bytes]:
        key = (os, column)
        if key not in self._counts:
            self._counts[key] = Counter(row.value(column) for row in self.cohorts.get(os, ()))
        return self._counts[key]

    def figures(self, os: str, column: str) -> UniquenessStats:
        """The uniqueness of a column in a cohort."""
        return uniqueness(row.value(column) for row in self.cohorts.get(os, ()))

    def _browser_figures(self) -> list[dict[str, Any]]:
        """The visitor report's ``cohorts[]``: the largest first."""
        if self._figures is None:
            found = [
                (os, self.figures(os, fingerprint_column("browserFP")))
                for os, rows in self.cohorts.items()
                if len(rows) >= MIN_COUNT
            ]
            self._figures = [
                {
                    "os": os,
                    "sampleSize": stats.sample_size,
                    "shareUnique": stats.share_unique,
                    "simpson": stats.simpson,
                }
                for os, stats in sorted(found, key=lambda item: (-item[1].sample_size, item[0]))
            ]
        return self._figures

    def compare(
        self, record: Record, *, session_id: str, stored_ids: Iterable[str]
    ) -> dict[str, Any] | None:
        """How unique the visitor's browser fingerprint is among the browsers of its OS family
        (``visitor-uniqueness-v1``): the visitor report's ``uniqueness`` without ``dataset``.

        ``stored_ids`` are the first-party ids of the visitor's session, as the observations
        name them: they and the session say which of the browsers is the visitor's own. ``None``
        when there are fewer than ``MIN_COUNT`` others, or the session has no fingerprint that
        can be compared: one of a whole browser.
        """
        column = fingerprint_column("browserFP")
        values = _columns_of(record)
        if not record.full or column not in values:
            return None
        keys = {self.selection.key_of(stored_id=stored_id) for stored_id in stored_ids}
        keys.add(self.selection.key_of(session_id=session_id))
        own = [self._units[key] for key in keys if key is not None and key in self._units]
        own = [row for row in own if os_family(row.observation.os) == record.os]
        size = len(self.cohorts.get(record.os, ())) - len(own)
        if size < MIN_COUNT:
            return None

        def matches(column: str) -> int:
            value = values[column]
            mine = sum(1 for row in own if row.value(column) == value)
            return self._count(record.os, column)[value] - mine

        found = matches(column)
        signals = [
            (signal_id, (size + 1) / (matches(signal_column(signal_id)) + 1))
            for signal_id, value in record.signals.items()
            if value is not None
        ]
        return {
            "algorithm": record.algorithms["browserFP"],
            "cohorts": self._browser_figures(),
            "fingerprint": "browserFP",
            "matches": found,
            "oneIn": (size + 1) / (found + 1),
            "os": record.os,
            "rarestSignals": [
                {"oneIn": one_in, "signal": signal_id}
                for signal_id, one_in in sorted(signals, key=lambda item: (-item[1], item[0]))
            ],
            "sampleSize": size,
            "unit": self.selection.unit,
            "window": self.window,
        }
