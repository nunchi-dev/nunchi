"""What waits for analysis, and in which order.

A visitor waits for a report for 15 seconds at most, so the session sealed last goes first: in
an overload, the visits that nobody waits for any more are late instead of all of them. Two lanes
keep bundles that are slow, by accident or on purpose, away from the others: the fast lane gives
up early on a bundle that is large or takes long, and hands it to the slow lane, where such
bundles wait for each other.

A bundle that cannot be analysed is *parked*. The pending list names it on every visit of the
worker, which passes it over until its time is over, or new evidence changes its inputs. A
session that was slow or parked once stays in the slow lane, whatever evidence it adds.
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from enum import Enum
from typing import Any, Final

from nunchi_analysis.worker.client import Pending

__all__ = ["PARK_LONG", "PARK_SHORT", "Backlog", "Lane"]

PARK_SHORT: Final = 600.0
"""Seconds before a bundle that took too long is tried again; they double with each try."""
PARK_LONG: Final = 6 * 3600.0
"""Seconds before a bundle that is malformed is tried again: the same bytes give the same end."""
_WAITING_MAX: Final = 20_000
"""Sessions that wait in memory; past that the oldest is left to the pending list."""
_REMEMBERED_MAX: Final = 20_000
_STRIKES: Final = 3


class Lane(Enum):
    FAST = "fast"
    SLOW = "slow"


@dataclass(slots=True)
class _Parked:
    inputs: str
    until: float
    strikes: int


def _trim(remembered: OrderedDict[str, Any]) -> None:
    while len(remembered) > _REMEMBERED_MAX:
        remembered.popitem(last=False)


class Backlog:
    """The sessions to analyse. Safe for several threads."""

    def __init__(self) -> None:
        self._changed = threading.Condition()
        self._waiting: dict[Lane, dict[str, Pending]] = {Lane.FAST: {}, Lane.SLOW: {}}
        self._not_before: dict[str, float] = {}
        self._running: dict[str, str] = {}  # sid: the inputs that are being analysed
        self._parked: OrderedDict[str, _Parked] = OrderedDict()
        self._slow: OrderedDict[str, None] = OrderedDict()
        self._strikes: OrderedDict[str, int] = OrderedDict()
        self._closed = False

    def __len__(self) -> int:
        with self._changed:
            return sum(len(lane) for lane in self._waiting.values())

    def offer(self, item: Pending) -> bool:
        """Takes a session of the pending list, unless it is here already, is being analysed, or
        is parked."""
        with self._changed:
            parked = self._parked.get(item.sid)
            if parked and parked.inputs == item.inputs and time.monotonic() < parked.until:
                return False
            if self._running.get(item.sid) == item.inputs:
                return False
            self._put(Lane.SLOW if item.sid in self._slow else Lane.FAST, item)
            return True

    def _put(self, lane: Lane, item: Pending) -> None:
        waiting = self._waiting[lane]
        if item.sid not in waiting and len(waiting) >= _WAITING_MAX:
            oldest = min(waiting.values(), key=lambda other: other.sealed_at)
            del waiting[oldest.sid]
            self._not_before.pop(oldest.sid, None)
        waiting[item.sid] = item
        self._changed.notify_all()

    def take(self, lane: Lane, wait: float) -> Pending | None:
        """The session of the lane that was sealed last, or ``None`` after ``wait`` seconds.
        ``done``, ``later`` or ``park`` gives it back."""
        deadline = time.monotonic() + wait
        with self._changed:
            while not self._closed:
                now = time.monotonic()
                ready = [
                    item
                    for sid, item in self._waiting[lane].items()
                    if sid not in self._running and self._not_before.get(sid, 0.0) <= now
                ]
                if ready:
                    item = max(ready, key=lambda other: other.sealed_at)
                    del self._waiting[lane][item.sid]
                    self._not_before.pop(item.sid, None)
                    self._running[item.sid] = item.inputs
                    return item
                if now >= deadline:
                    return None
                # A session that may be tried again later wakes nobody.
                self._changed.wait(min(deadline - now, 0.5))
        return None

    def done(self, item: Pending, inputs: str | None = None) -> None:
        """The session was analysed, with the bundle's ``inputs``, or is gone."""
        with self._changed:
            self._running.pop(item.sid, None)
            self._parked.pop(item.sid, None)
            self._strikes.pop(item.sid, None)
            for waiting in self._waiting.values():
                again = waiting.get(item.sid)
                if again is not None and again.inputs == inputs:  # listed meanwhile
                    del waiting[item.sid]
            self._changed.notify_all()

    def later(self, item: Pending, delay: float) -> None:
        """The session is to be tried again, after ``delay`` seconds."""
        with self._changed:
            self._running.pop(item.sid, None)
            if not any(item.sid in waiting for waiting in self._waiting.values()):
                self._not_before[item.sid] = time.monotonic() + delay
                self._put(Lane.SLOW if item.sid in self._slow else Lane.FAST, item)
            self._changed.notify_all()  # it was listed again meanwhile, with newer evidence

    def interrupted(self, item: Pending, *, strike: bool) -> bool:
        """The server went away: the session is to be tried again. Returns ``True``, and leaves
        it to ``park``, when that was its ``_STRIKES``-th ``strike``: the server was there
        before."""
        with self._changed:
            strikes = self._strikes.pop(item.sid, 0) + strike
            if strikes >= _STRIKES:
                return True
            if strikes:
                self._strikes[item.sid] = strikes
                _trim(self._strikes)
            self.later(item, 1.0)
            return False

    def slow(self, item: Pending) -> None:
        """The session is for the slow lane."""
        with self._changed:
            self._running.pop(item.sid, None)
            self._remember_slow(item.sid)
            self._put(Lane.SLOW, self._waiting[Lane.FAST].pop(item.sid, item))

    def _remember_slow(self, sid: str) -> None:
        self._slow[sid] = None
        self._slow.move_to_end(sid)
        _trim(self._slow)

    def park(self, item: Pending, seconds: float) -> float:
        """The session cannot be analysed: leaves it alone for ``seconds``, doubled for every
        time before, up to ``PARK_LONG``. Returns how long."""
        with self._changed:
            self._running.pop(item.sid, None)
            self._remember_slow(item.sid)
            fresh = self._waiting[Lane.FAST].pop(item.sid, None)
            if fresh is not None:
                self._put(Lane.SLOW, fresh)
            before = self._parked.pop(item.sid, None)
            strikes = before.strikes + 1 if before else 1
            delay = min(seconds * 2 ** min(strikes - 1, 10), PARK_LONG)
            self._parked[item.sid] = _Parked(item.inputs, time.monotonic() + delay, strikes)
            _trim(self._parked)
            self._changed.notify_all()
            return delay

    def close(self) -> None:
        """Wakes everyone who waits."""
        with self._changed:
            self._closed = True
            self._changed.notify_all()
