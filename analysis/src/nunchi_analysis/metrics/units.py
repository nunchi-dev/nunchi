"""Unit of counting: deduplication layer 5 (docs/specs/dedup.md, ADR 0005).

Population statistics count each *browser instance* once per reporting window, using its latest
full observation, so frequent visitors do not weigh more than rare ones. Traffic flagged as
automation is counted separately.

Identity (``units-browser-instance-v1``; dedup.md §5: "the first-party stored identifier when
present, otherwise the linked visitorId"):

- Observations of one session, and observations carrying the same first-party stored
  identifier, are one browser instance, transitively: the browser itself holds both.
- ``Observation.stored_id`` is the first-party identifier the browser holds in that session:
  the one its requests carried or the one the server issued in it. It is ``firstPartyId`` of
  the session's ``storage.persistence-audit`` server record (the identifier the browser holds
  when the session ends), which the capture server writes for a request that carries the cookie
  and for a contribution that issues or renews it. The session in which a visitor opts in so
  belongs to that identifier like every later one; otherwise a visitor who contributes again
  on a later visit would be counted twice.
- A session can hold two identifiers: it started with one cookie and the opt-in request came
  without it, so the server issued another. The record lists the others the session saw as
  ``otherFirstPartyIds``; they are ``Observation.other_stored_ids``. A cookie token is proof
  that one browser held them, not a guess, so they are one instance (as when the observations
  of one session carry different identifiers). ``stored_ids_from_audit`` reads both members.
- A ``visitorId`` comes from fuzzy matching, which links distinct browsers whose fingerprints
  collide (ADR 0005), so it never joins an instance that holds a stored identifier, to another
  one or to anything else: counting them as one would remove exactly the collisions the
  statistics measure. It only joins instances without a stored identifier (cookies blocked,
  private mode, visitors who never opted in), which then form one instance. A browser that
  cleared its cookie is therefore counted twice.
- The unit key is ``stored:<id>`` (the smallest stored identifier) when the instance holds one,
  else ``visitor:<id>`` (the smallest ``visitorId``), else ``session:<id>``. All observations
  given, inside the window or not, contribute links. A key cannot be built from the identifier
  a browser holds, since an instance can hold several: ``UnitSelection.key_of`` looks it up.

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

__all__ = [
    "UNITS",
    "Observation",
    "SelectedUnit",
    "UnitSelection",
    "select_units",
    "stored_ids_from_audit",
]

UNITS: Final = "units-browser-instance-v1"


@dataclass(frozen=True, slots=True)
class Observation:
    """One observation of a browser, as the analysis pipeline hands it to the statistics.

    ``stored_id`` is the first-party identifier the browser holds in this session, including the
    session in which the server issued it (the opt-in), not only sessions whose requests carried
    it; ``other_stored_ids`` are further identifiers the same session held, when the cookie was
    replaced during it. See the module docstring.
    """

    session_id: str
    observed_at: datetime
    measurements: Mapping[str, Hashable] = field(default_factory=dict, hash=False)
    stored_id: str | None = None
    visitor_id: str | None = None
    os: str | None = None
    automation: bool = False
    full: bool = True
    payload_id: str | None = None
    other_stored_ids: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if self.observed_at.tzinfo is None:
            raise ValueError("observed_at must be timezone-aware")
        if isinstance(self.other_stored_ids, str):
            raise TypeError("other_stored_ids is a sequence of identifiers, not one string")
        object.__setattr__(self, "measurements", MappingProxyType(dict(self.measurements)))
        object.__setattr__(self, "other_stored_ids", tuple(self.other_stored_ids))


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
    stored_keys: Mapping[str, str] = field(default_factory=dict, hash=False, repr=False)
    session_keys: Mapping[str, str] = field(default_factory=dict, hash=False, repr=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "stored_keys", MappingProxyType(dict(self.stored_keys)))
        object.__setattr__(self, "session_keys", MappingProxyType(dict(self.session_keys)))

    def key_of(self, *, stored_id: str | None = None, session_id: str | None = None) -> str | None:
        """Key of the unit that holds a first-party identifier, else a session; ``None`` when no
        observation given to ``select_units`` (inside the window or not) carried it.

        An instance can hold several identifiers (a session whose cookie was replaced links
        them) and is named after the smallest, so its key is looked up here, never built from
        the identifier a browser holds: for example for ``visitor_uniqueness(exclude_unit=…)``.
        """
        if stored_id is not None and stored_id in self.stored_keys:
            return self.stored_keys[stored_id]
        if session_id is not None:
            return self.session_keys.get(session_id)
        return None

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


def stored_ids_from_audit(raw: Any) -> tuple[str | None, tuple[str, ...]]:
    """``(stored_id, other_stored_ids)`` of a session, from the raw of its
    ``storage.persistence-audit`` server record.

    ``firstPartyId`` is the identifier the browser holds when the session ends;
    ``otherFirstPartyIds`` lists the others the session saw and is left out when there is none.
    Both hold derived identifiers (``v_…``), never cookie tokens. A session without the record,
    and members that are not non-empty strings, give no identifier.
    """
    if not isinstance(raw, Mapping):
        return None, ()
    first = raw.get("firstPartyId")
    stored = first if isinstance(first, str) and first else None
    others = raw.get("otherFirstPartyIds")
    if not isinstance(others, (list, tuple)):
        return stored, ()
    rest = dict.fromkeys(i for i in others if isinstance(i, str) and i and i != stored)
    return stored, tuple(rest)


_Node = tuple[str, str]


def _stored_ids(observation: Observation) -> list[str]:
    """Every first-party identifier the observation's session held."""
    return [i for i in (observation.stored_id, *observation.other_stored_ids) if i]


def _unit_names(items: Iterable[Observation]) -> tuple[dict[str, str], dict[str, str]]:
    """Unit key of every session id, and of every stored identifier (identity rules in the
    module docstring)."""
    observations = list(items)
    links = _Links()
    for observation in observations:
        session = ("session", observation.session_id)
        links.find(session)
        for stored_id in _stored_ids(observation):
            links.union(session, ("stored", stored_id))
    sessions: dict[_Node, set[str]] = {}
    stored: dict[_Node, set[str]] = {}
    visitors: dict[_Node, set[str]] = {}
    for observation in observations:
        instance = links.find(("session", observation.session_id))
        sessions.setdefault(instance, set()).add(observation.session_id)
        for stored_id in _stored_ids(observation):
            stored.setdefault(instance, set()).add(stored_id)
        if observation.visitor_id:
            visitors.setdefault(instance, set()).add(observation.visitor_id)
    names = {instance: f"stored:{min(ids)}" for instance, ids in stored.items()}
    loose = _Links()  # instances without a stored identifier, joined through their visitorIds
    for instance in sessions:
        if instance not in names:
            loose.find(instance)
            for visitor in visitors.get(instance, ()):
                loose.union(instance, ("visitor", visitor))
    groups: dict[_Node, list[_Node]] = {}
    for instance in sessions:
        if instance not in names:
            groups.setdefault(loose.find(instance), []).append(instance)
    for group in groups.values():
        ids: set[str] = set().union(*(visitors.get(instance, set()) for instance in group))
        if ids:
            name = f"visitor:{min(ids)}"
        else:
            name = f"session:{min(set().union(*(sessions[instance] for instance in group)))}"
        for instance in group:
            names[instance] = name
    by_session = {s: names[instance] for instance, ids in sessions.items() for s in ids}
    by_stored = {i: names[instance] for instance, ids in stored.items() for i in ids}
    return by_session, by_stored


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

    names, stored_keys = _unit_names(items)
    in_window = [(names[o.session_id], o) for o in items if start <= o.observed_at < end]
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
        stored_keys=stored_keys,
        session_keys=names,
    )
