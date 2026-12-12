"""What waits for analysis, and in which order.

A visitor waits for a report for 15 seconds at most, so the session sealed last goes first: in
an overload, the visits that nobody waits for any more are late instead of all of them. Two lanes
keep bundles that are slow, by accident or on purpose, away from the others: the fast lane gives
up early on a bundle that is large or takes long, and hands it to the slow lane, where such
bundles wait for each other.

Every visit begins with an *early* bundle, which holds no payload yet. The report shows an
analysis until the next one, so an analysis of the early bundle would pass for that of the
payload, which comes seconds later. An early bundle is left alone for a while
(``wait_for_payload``), and so is one that cannot be analysed (``park``): the pending list goes on
naming them, and ``offer`` passes them over until their time is over, or until new evidence
changes their inputs.

New evidence goes before new sessions. It is how a visitor's payload gets past a flood of
sessions that never send one: the worker has seen the visitor's early bundle before, and looking at
an early bundle takes milliseconds. Sessions whose time is over come last.

Among the others, the networks take turns (issue #82). The pending list tags each session with
the network that started it, and one network may open as many sessions as the jobs can analyse,
each with an ordinary payload. Were the session sealed last the first of them all, the visitors of
the other networks would be passed over while their pages wait. So the network whose last turn is
longest ago goes first, and the session sealed last is the first of its network only. New evidence
and new sessions share the turns: a visitor whose payload is there before the worker first lists
the session is a new session, and is not to wait behind a flood of payloads. A look at an early
bundle is no turn, and a turn counts for as long as a page waits: a network that had one before is
not to wait behind every network that the worker never saw. A server that gives no tags has one
network, and the order of the seals.

All that is remembered is bounded. What does not fit in a lane is dropped and comes back with the
pending list: the oldest session of the network with the most that wait, which is the one that
fills the lane. When more sessions are left alone than fit, the ones forgotten must not come back
at once, or each visit of the list would cost as many exports: no session that was sealed before
them, and that the worker does not know, is taken until their time is over.
"""

from __future__ import annotations

import bisect
import threading
import time
from collections import OrderedDict, deque
from collections.abc import Iterator
from dataclasses import dataclass
from enum import Enum
from typing import Any, Final

from nunchi_analysis.worker.client import Pending

__all__ = ["PARK_LONG", "PARK_SHORT", "Backlog", "Lane", "strike"]

PARK_SHORT: Final = 600.0
"""Seconds before a bundle that took too long is tried again; they double with each try."""
PARK_LONG: Final = 6 * 3600.0
"""Seconds before a bundle that is malformed is tried again: the same bytes give the same end."""
_WAITING_MAX: Final = 20_000
"""Sessions that wait in one lane."""
_REMEMBERED_MAX: Final = 50_000
"""Sessions that are left alone, and those that were slow or interrupted."""
_INTERRUPTED: Final = 1.0
"""Seconds before a session is tried again with which the server went away."""
_STRIKES: Final = 3

_TURN_KEPT: Final = 15.0
"""Seconds that a network's last turn counts: as long as a page waits for its report. A network
that floods has a turn all the time; the visitors of one that had a turn before are not to wait
behind every network that had none."""

_RANKS: Final = range(3)
_RETRY, _NEW, _EVIDENCE = _RANKS
"""The ranks of what waits: a session whose time is over, one that is seen for the first time,
and new evidence of one that was seen before."""
_TIERS: Final = range(2)


def strike(up: bool, exported: float, last: float | None) -> float:
    """What it counts against a bundle when the server fails with it: one, or a quarter when all
    the exports fail, as far as is known. They do not when they were ``up`` before, or when another
    bundle was ``exported`` since the server failed with this one ``last``."""
    return 1.0 if up or (last is not None and exported > last) else 0.25


class Lane(Enum):
    FAST = "fast"
    SLOW = "slow"


@dataclass(slots=True)
class _Rest:
    """A session that is left alone until a time, for the evidence it had."""

    inputs: str
    sealed_at: str
    until: float
    strikes: int = 0
    early: bool = False


class _Line:
    """The sessions that wait in one lane: those whose time is over last, and before them the
    networks in turn; of one network, new evidence first, then new sessions, each the one sealed
    last first.

    A network has had its turn when a session of it is taken (``served``). The one whose last
    turn is longest ago goes first, and before it those that had none for ``_TURN_KEPT`` seconds:
    among them, the one with new evidence, then the one with the session sealed last. New
    evidence and new sessions share the turns, so a visitor whose payload is there before the
    worker first sees the session is not left behind a network that floods with payloads."""

    def __init__(self) -> None:
        self._items: dict[str, tuple[int, Pending]] = {}
        # The sessions of one network that wait in one tier (_tier), by rank and then by when
        # they were sealed.
        self._groups: dict[tuple[int, str], list[tuple[int, str, str]]] = {}
        # One key for each of these groups (``_key``). The last one is the first to go.
        self._order: list[tuple[int, int, int, str, str]] = []
        # One key for each group by its size (``_size``). The first one loses a session when the
        # lane is full.
        self._sizes: list[tuple[int, int, int, str, str]] = []
        # network: the number of its last turn, and when it was.
        self._served: dict[str, tuple[int, float]] = {}
        # The turns in the order they were taken, to forget them (``forget``): when, the number,
        # and the network. An entry whose network has had another turn since counts for nothing.
        self._turned: deque[tuple[float, int, str]] = deque()
        self._turns = 0

    def __len__(self) -> int:
        return len(self._items)

    def __iter__(self) -> Iterator[Pending]:
        """The first to go, then what goes when that one cannot."""
        for tier, _, _, _, network in reversed(self._order):
            for _, _, sid in reversed(self._groups[tier, network]):
                yield self._items[sid][1]

    def get(self, sid: str) -> Pending | None:
        found = self._items.get(sid)
        return None if found is None else found[1]

    def rank(self, sid: str) -> int:
        return self._items[sid][0]

    @property
    def turns(self) -> int:
        """The number of the last turn."""
        return self._turns

    def _key(self, tier: int, network: str) -> tuple[int, int, int, str, str]:
        """Where a group stands: by its tier, then by the last turn of its network, then by its
        first session (new evidence, then the one sealed last)."""
        turn, _ = self._served.get(network, (0, 0.0))
        rank, sealed_at, _ = self._groups[tier, network][-1]
        return (tier, -turn, rank, sealed_at, network)

    def _size(self, tier: int, network: str) -> tuple[int, int, int, str, str]:
        """Which group loses a session first when the lane is full: of the lowest tier, the one
        with the most sessions, and then the one whose last session is the oldest."""
        group = self._groups[tier, network]
        rank, sealed_at, _ = group[0]
        return (tier, -len(group), rank, sealed_at, network)

    def _stand(self, tier: int, network: str) -> None:
        bisect.insort(self._order, self._key(tier, network))
        bisect.insort(self._sizes, self._size(tier, network))

    def _leave(self, tier: int, network: str) -> None:
        """Before anything changes of which the group's keys are made."""
        del self._order[bisect.bisect_left(self._order, self._key(tier, network))]
        del self._sizes[bisect.bisect_left(self._sizes, self._size(tier, network))]

    def put(self, item: Pending, rank: int) -> None:
        self.pop(item.sid)
        self._items[item.sid] = (rank, item)
        tier = _tier(rank)
        group = self._groups.get((tier, item.network))
        if group is None:
            group = self._groups[tier, item.network] = []
        else:
            self._leave(tier, item.network)
        bisect.insort(group, (rank, item.sealed_at, item.sid))
        self._stand(tier, item.network)

    def pop(self, sid: str) -> Pending | None:
        found = self._items.pop(sid, None)
        if found is None:
            return None
        rank, item = found
        tier = _tier(rank)
        group = self._groups[tier, item.network]
        self._leave(tier, item.network)
        del group[bisect.bisect_left(group, (rank, item.sealed_at, sid))]
        if group:
            self._stand(tier, item.network)
        else:
            del self._groups[tier, item.network]
        return item

    def pop_last(self) -> Pending | None:
        """Lets go of a session of the network that fills the lane: of the lowest tier, the
        network with the most sessions, and of it the session that would be its last to go."""
        tier, _, _, _, network = self._sizes[0]
        return self.pop(self._groups[tier, network][0][2])

    def served(self, network: str, now: float) -> tuple[int, float] | None:
        """The network has had its turn: a session of it was taken. Returns the turn it had
        before, for ``give_back``."""
        before = self._served.get(network)
        self._turns += 1
        self._renumber(network, (self._turns, now))
        self._turned.append((now, self._turns, network))
        while len(self._served) > _REMEMBERED_MAX:  # then it is as one that had no turn
            self._drop_oldest()
        return before

    def give_back(self, network: str, before: tuple[int, float] | None, turn: int) -> None:
        """The session that the network's turn ``turn`` took was early: looking at it took
        moments, so the network has the turn ``before`` again, unless it had another since."""
        now = self._served.get(network)
        if now is None or now[0] != turn:
            return
        self._renumber(network, before)
        if before is not None:  # forgotten in its time, or later if turns came in between
            self._turned.append((before[1], before[0], network))

    def forget(self, now: float) -> None:
        """Forgets the turns that are older than ``_TURN_KEPT`` seconds."""
        while self._turned and now - self._turned[0][0] > _TURN_KEPT:
            self._drop_oldest()

    def _drop_oldest(self) -> None:
        at, turn, network = self._turned.popleft()
        if self._served.get(network) == (turn, at):
            self._renumber(network, None)

    def _renumber(self, network: str, turn: tuple[int, float] | None) -> None:
        waiting = [tier for tier in _TIERS if (tier, network) in self._groups]
        for tier in waiting:
            self._leave(tier, network)
        if turn is None:
            self._served.pop(network, None)
        else:
            self._served[network] = turn
        for tier in waiting:
            self._stand(tier, network)


def _tier(rank: int) -> int:
    """Sessions whose time is over wait behind the others; new evidence and new sessions share
    the turns."""
    return 0 if rank == _RETRY else 1


def _trim(remembered: OrderedDict[str, Any]) -> None:
    while len(remembered) > _REMEMBERED_MAX:
        remembered.popitem(last=False)


class Backlog:
    """The sessions to analyse. Safe for several threads."""

    def __init__(self) -> None:
        self._changed = threading.Condition()
        self._lines = {lane: _Line() for lane in Lane}
        self._not_before: dict[str, float] = {}  # of those that wait
        self._running: dict[str, str] = {}  # sid: the inputs that are being analysed
        self._ranks: dict[str, int] = {}  # sid: the rank that a session being analysed had
        # sid: of a session being analysed, its lane, the turn that its network had before, and
        # its own.
        self._turns: dict[str, tuple[Lane, tuple[int, float] | None, int]] = {}
        self._resting: OrderedDict[str, _Rest] = OrderedDict()
        self._slow: OrderedDict[str, None] = OrderedDict()
        self._strikes: OrderedDict[str, tuple[float, float]] = OrderedDict()
        # How many each session has, and when it got the last one.
        self._cramped: OrderedDict[str, int] = OrderedDict()
        self._forgotten = ("", 0.0)  # when the last of those left alone was sealed, and until when
        self._closed = False

    def __len__(self) -> int:
        with self._changed:
            return sum(len(line) for line in self._lines.values())

    def offer(self, item: Pending) -> bool:
        """Takes a session of the pending list, unless it is here with this evidence already, is
        being analysed, or is left alone."""
        sid = item.sid
        with self._changed:
            rank = _NEW
            rest = self._resting.get(sid)
            if rest is not None:
                if rest.inputs != item.inputs:
                    rank = _EVIDENCE
                elif time.monotonic() < rest.until:
                    return False
                else:
                    rank = _RETRY
            running = self._running.get(sid)
            if running is not None:
                if running == item.inputs:
                    return False
                rank = _EVIDENCE
            line = self._line_of(sid)
            waits = line.get(sid)
            if waits is not None:
                if waits.inputs == item.inputs:
                    line.put(item, line.rank(sid))
                    return False
                rank = _EVIDENCE
            sealed_at, until = self._forgotten
            if rank == _NEW and item.sealed_at <= sealed_at and time.monotonic() < until:
                return False
            self._not_before.pop(sid, None)
            self._put(item, rank)
            return True

    def _line_of(self, sid: str) -> _Line:
        """The slow lane for a session that was slow, as long as it is remembered, and for one
        that waits there: forgotten, it would wait in both lanes."""
        slow = self._lines[Lane.SLOW]
        return slow if sid in self._slow or slow.get(sid) is not None else self._lines[Lane.FAST]

    def _put(self, item: Pending, rank: int) -> None:
        line = self._line_of(item.sid)
        line.put(item, rank)
        if len(line) > _WAITING_MAX:
            left_out = line.pop_last()
            if left_out is not None:
                self._not_before.pop(left_out.sid, None)
        self._changed.notify_all()

    def take(self, lane: Lane, wait: float) -> Pending | None:
        """The session that goes first in the lane, or ``None`` after ``wait`` seconds. ``done``
        or one of the others gives it back."""
        deadline = time.monotonic() + wait
        line = self._lines[lane]
        with self._changed:
            while not self._closed:
                now = time.monotonic()
                line.forget(now)
                for item in line:
                    if item.sid in self._running or self._not_before.get(item.sid, 0.0) > now:
                        continue
                    self._ranks[item.sid] = line.rank(item.sid)
                    line.pop(item.sid)
                    before = line.served(item.network, now)
                    self._turns[item.sid] = (lane, before, line.turns)
                    self._not_before.pop(item.sid, None)
                    self._running[item.sid] = item.inputs
                    return item
                if now >= deadline:
                    return None
                # A session that may be tried again by now wakes nobody.
                self._changed.wait(min(deadline - now, 0.5))
        return None

    def done(self, item: Pending, inputs: str | None = None) -> None:
        """The session was analysed, with the bundle's ``inputs``, or is gone."""
        with self._changed:
            self._running.pop(item.sid, None)
            self._ranks.pop(item.sid, None)
            self._turns.pop(item.sid, None)
            self._resting.pop(item.sid, None)
            self._strikes.pop(item.sid, None)
            self._cramped.pop(item.sid, None)
            line = self._line_of(item.sid)
            waits = line.get(item.sid)
            if waits is not None and waits.inputs == inputs:  # listed meanwhile
                line.pop(item.sid)
            self._changed.notify_all()

    def later(self, item: Pending, delay: float) -> None:
        """The session is to be tried again, after ``delay`` seconds, where it was before."""
        with self._changed:
            self._running.pop(item.sid, None)
            self._turns.pop(item.sid, None)
            rank = self._ranks.pop(item.sid, _NEW)
            if self._line_of(item.sid).get(item.sid) is None:  # else with newer evidence
                self._not_before[item.sid] = time.monotonic() + delay
                self._put(item, rank)
            self._changed.notify_all()

    def interrupted(self, item: Pending, *, up: bool, exported: float) -> bool:
        """The server failed with the session, which is to be tried again. Returns ``True``, and
        leaves it to ``park``, when that makes ``_STRIKES`` strikes (``strike``)."""
        with self._changed:
            strikes, last = self._strikes.pop(item.sid, (0.0, None))
            strikes += strike(up, exported, last)
            if strikes >= _STRIKES:
                return True
            self._strikes[item.sid] = (strikes, time.monotonic())
            _trim(self._strikes)
            self.later(item, _INTERRUPTED)
            return False

    def no_room(self, item: Pending, delay: float) -> bool:
        """There is no room for the session's bundle: it is to be tried again, after ``delay``
        seconds. Returns ``True``, and leaves it to ``park``, from the third time in a row on: it
        may be the bundle that does not fit."""
        with self._changed:
            times = self._cramped.pop(item.sid, 0) + 1
            self._cramped[item.sid] = times
            _trim(self._cramped)
            if times >= _STRIKES:
                return True
            self.later(item, delay)
            return False

    def slow(self, item: Pending) -> None:
        """The session is for the slow lane."""
        with self._changed:
            self._running.pop(item.sid, None)
            self._turns.pop(item.sid, None)
            rank = self._ranks.pop(item.sid, _NEW)
            if not self._to_slow(item.sid):
                self._put(item, rank)

    def _to_slow(self, sid: str) -> bool:
        """Keeps the session to the slow lane from here. Whether newer evidence of it waits."""
        waits = self._line_of(sid).pop(sid)
        self._slow[sid] = None
        self._slow.move_to_end(sid)
        _trim(self._slow)
        if waits is not None:
            self._put(waits, _NEW)
        return waits is not None

    def _rest(self, item: Pending, rest: _Rest) -> None:
        self._running.pop(item.sid, None)
        self._ranks.pop(item.sid, None)
        self._turns.pop(item.sid, None)
        self._resting.pop(item.sid, None)
        self._resting[item.sid] = rest
        while len(self._resting) > _REMEMBERED_MAX:
            _, gone = self._resting.popitem(last=False)
            sealed_at, until = self._forgotten
            self._forgotten = (max(sealed_at, gone.sealed_at), max(until, gone.until))
        self._changed.notify_all()

    def wait_for_payload(self, item: Pending, seconds: float) -> None:
        """The session's bundle is early: leaves it alone for ``seconds``."""
        with self._changed:
            self._cramped.pop(item.sid, None)
            turn = self._turns.pop(item.sid, None)
            if turn is not None:  # it was this one's turn, and nobody waits for an early bundle
                lane, before, number = turn
                self._lines[lane].give_back(item.network, before, number)
            until = time.monotonic() + seconds
            self._rest(item, _Rest(item.inputs, item.sealed_at, until, early=True))

    def has_waited(self, item: Pending) -> bool:
        """Whether the session's bundle is early, and its time is over."""
        with self._changed:
            rest = self._resting.get(item.sid)
            if rest is None or not rest.early or rest.inputs != item.inputs:
                return False
            return time.monotonic() >= rest.until

    def park(self, item: Pending, seconds: float) -> float:
        """The session cannot be analysed: leaves it alone for ``seconds``, doubled for every
        time before, up to ``PARK_LONG``. Returns how long."""
        with self._changed:
            before = self._resting.get(item.sid)
            strikes = before.strikes + 1 if before else 1
            delay = min(seconds * 2 ** min(strikes - 1, 10), PARK_LONG)
            self._to_slow(item.sid)
            until = time.monotonic() + delay
            self._rest(item, _Rest(item.inputs, item.sealed_at, until, strikes=strikes))
            return delay

    def close(self) -> None:
        """Wakes everyone who waits."""
        with self._changed:
            self._closed = True
            self._changed.notify_all()
