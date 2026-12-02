"""Unit of counting: deduplication layer 5 (docs/specs/dedup.md, ADR 0005).

Population statistics count each *browser instance* once per reporting window, using its latest
full observation, so frequent visitors do not weigh more than rare ones. Traffic flagged as
automation is counted separately.

Identity (``units-browser-instance-v1``):

- Observations are linked into one browser instance when they share a session id, a first-party
  stored identifier or a linked ``visitorId``. Linking is transitive, so a browser that cleared
  its cookie but was re-linked to the same ``visitorId`` stays one unit. All observations given,
  inside the window or not, contribute links.
- The unit key is ``visitor:<id>`` when the instance has a ``visitorId`` (the smallest one if
  several were linked), else ``stored:<id>``, else ``session:<id>``.

Selection:

- The window is ``window_days`` whole UTC days ending with the date ``to``, both inclusive: the
  instants from ``from`` 00:00Z up to, not including, the day after ``to``. This is the
  ``window {from, to, days}`` of the report schemas. ``to`` defaults to the UTC date of the
  latest observation; a report of the latest complete window passes the day before it is made.
- Observations are split into human and automation traffic first; each pool selects, per unit,
  its latest *full* observation in the window (ties broken by session id, then payload id). An
  observation is full when its measurements describe the whole browser: a ``full`` payload, or a
  ``delta`` merged onto the stored state by the pipeline.
- Units seen in the window without any full observation are counted but not represented.
"""

from __future__ import annotations

from collections.abc import Hashable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
from types import MappingProxyType
from typing import Any, Final

__all__ = ["UNITS", "Observation", "SelectedUnit", "UnitSelection", "select_units"]

UNITS: Final = "units-browser-instance-v1"


@dataclass(frozen=True, slots=True)
class Observation:
    """One observation of a browser, as the analysis pipeline hands it to the statistics."""

    session_id: str
    observed_at: datetime
    measurements: Mapping[str, Hashable] = field(default_factory=dict, hash=False)
    stored_id: str | None = None
    visitor_id: str | None = None
    os: str | None = None
    automation: bool = False
    full: bool = True
    payload_id: str | None = None

    def __post_init__(self) -> None:
        if self.observed_at.tzinfo is None:
            raise ValueError("observed_at must be timezone-aware")
        object.__setattr__(self, "measurements", MappingProxyType(dict(self.measurements)))


@dataclass(frozen=True, slots=True)
class SelectedUnit:
    """A counted browser instance: its key, representative observation and activity."""

    key: str
    observation: Observation
    observations_in_window: int


@dataclass(frozen=True, slots=True)
class UnitSelection:
    """Representatives of every browser instance active in the window, per traffic pool."""

    window_from: date
    window_to: date
    window_days: int
    units: tuple[SelectedUnit, ...]
    automation_units: tuple[SelectedUnit, ...]
    observations_in_window: int
    observations_outside_window: int
    units_without_full_observation: int
    automation_units_without_full_observation: int
    unit: str = "browser-instance"

    def as_dict(self) -> dict[str, Any]:
        return {
            "algo": UNITS,
            "automationSampleSize": len(self.automation_units),
            "automationUnitsWithoutFullObservation": self.automation_units_without_full_observation,
            "observationsInWindow": self.observations_in_window,
            "observationsOutsideWindow": self.observations_outside_window,
            "sampleSize": len(self.units),
            "unit": self.unit,
            "unitsWithoutFullObservation": self.units_without_full_observation,
            "window": {
                "days": self.window_days,
                "from": self.window_from.isoformat(),
                "to": self.window_to.isoformat(),
            },
        }


class _Links:
    """Union-find over identity nodes such as ``("session", "s1")``."""

    def __init__(self) -> None:
        self._parent: dict[tuple[str, str], tuple[str, str]] = {}

    def find(self, node: tuple[str, str]) -> tuple[str, str]:
        root = node
        while (parent := self._parent.setdefault(root, root)) != root:
            root = parent
        while node != root:  # path compression
            parent = self._parent[node]
            self._parent[node] = root
            node = parent
        return root

    def union(self, left: tuple[str, str], right: tuple[str, str]) -> None:
        a, b = self.find(left), self.find(right)
        if a != b:
            self._parent[max(a, b)] = min(a, b)


_KIND_ORDER: Final = {"visitor": 0, "stored": 1, "session": 2}


def _nodes(observation: Observation) -> list[tuple[str, str]]:
    nodes = [("session", observation.session_id)]
    if observation.stored_id:
        nodes.append(("stored", observation.stored_id))
    if observation.visitor_id:
        nodes.append(("visitor", observation.visitor_id))
    return nodes


def _sort_key(observation: Observation) -> tuple[datetime, str, str]:
    return (observation.observed_at, observation.session_id, observation.payload_id or "")


def _select(pairs: list[tuple[str, Observation]]) -> tuple[tuple[SelectedUnit, ...], int]:
    by_unit: dict[str, list[Observation]] = {}
    for key, observation in pairs:
        by_unit.setdefault(key, []).append(observation)
    selected: list[SelectedUnit] = []
    without_full = 0
    for key in sorted(by_unit):
        members = by_unit[key]
        full = [o for o in members if o.full]
        if not full:
            without_full += 1
            continue
        latest = max(full, key=_sort_key)
        selected.append(
            SelectedUnit(key=key, observation=latest, observations_in_window=len(members))
        )
    return tuple(selected), without_full


def select_units(
    observations: Iterable[Observation],
    *,
    window_days: int = 30,
    to: date | None = None,
) -> UnitSelection:
    """Pick one representative observation per browser instance and traffic pool.

    The window is ``window_days`` UTC days ending with ``to`` (inclusive).
    """
    if window_days < 1:
        raise ValueError("window_days must be at least 1")
    if isinstance(to, datetime):
        raise TypeError("to is a UTC date, not a datetime")
    items = list(observations)
    if to is None:
        latest = max((o.observed_at for o in items), default=None)
        to = latest.astimezone(UTC).date() if latest is not None else date(1970, 1, 1)
    first = to - timedelta(days=window_days - 1)
    start = datetime.combine(first, time(), tzinfo=UTC)
    end = datetime.combine(to + timedelta(days=1), time(), tzinfo=UTC)

    links = _Links()
    for observation in items:
        nodes = _nodes(observation)
        for node in nodes[1:]:
            links.union(nodes[0], node)
    members: dict[tuple[str, str], list[tuple[str, str]]] = {}
    for observation in items:
        for node in _nodes(observation):
            members.setdefault(links.find(node), []).append(node)
    names: dict[tuple[str, str], str] = {}
    for root, nodes in members.items():
        kind, value = min(set(nodes), key=lambda node: (_KIND_ORDER[node[0]], node[1]))
        names[root] = f"{kind}:{value}"
    in_window = [
        (names[links.find(("session", o.session_id))], o)
        for o in items
        if start <= o.observed_at < end
    ]
    human, human_missing = _select([(k, o) for k, o in in_window if not o.automation])
    bots, bot_missing = _select([(k, o) for k, o in in_window if o.automation])
    return UnitSelection(
        window_from=first,
        window_to=to,
        window_days=window_days,
        units=human,
        automation_units=bots,
        observations_in_window=len(in_window),
        observations_outside_window=len(items) - len(in_window),
        units_without_full_observation=human_missing,
        automation_units_without_full_observation=bot_missing,
    )
