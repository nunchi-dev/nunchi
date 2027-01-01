"""The worker's loops.

- ``poll`` reads the pending list into the backlog;
- ``feed`` follows the bundle feed into the dataset index;
- the fast lane's jobs and the slow lane's one job take sessions from the backlog, analyse their
  bundles and upload the results. With nothing to do, and now and then when there is much, they
  measure contributed sessions that the index does not know yet;
- ``stats`` uploads the report statistics once a day, and looks after the end of retentions.

Each is a thread with a connection of its own. The analysis itself runs in child processes
(``sandbox``), so the threads mostly wait.

The logs name sessions by their public id where a bundle could not be analysed, or at level
debug. They hold no token, no value of a bundle and no visitor id: an exception is logged by its
type and place, since its message may hold any of them.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import sqlite3
import threading
import time
import traceback
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any, Final

from nunchi_analysis.canonical import canonical_bytes
from nunchi_analysis.worker.backlog import PARK_LONG, PARK_SHORT, Backlog, Lane
from nunchi_analysis.worker.client import (
    MAX_UPLOAD,
    AdminClient,
    ExportFailed,
    Interrupted,
    Pending,
    Refused,
    Server,
    TooLarge,
    Unavailable,
    Unreachable,
    Unwritable,
)
from nunchi_analysis.worker.dataset import Dataset
from nunchi_analysis.worker.mirror import Mirror, Store, open_store
from nunchi_analysis.worker.population import WINDOW_DAYS, Population
from nunchi_analysis.worker.result import ANOMALIES_PART, FINGERPRINTS, UNIQUENESS_PART, Record
from nunchi_analysis.worker.sandbox import DISK, Early, Failed, Outcome, Sandbox, Stopped
from nunchi_analysis.worker.stats import report_statistics
from nunchi_analysis.worker.workdir import WorkDir

__all__ = ["FAST_TIMEOUT", "MIB", "Settings", "Worker"]

log = logging.getLogger(__name__)

MIB: Final = 1024 * 1024
FAST_TIMEOUT: Final = 6.0
_PENDING_PAGE: Final = 1000
_FEED_PAGE: Final = 1000
_CONFLICTS: Final = 3
"""How often a bundle that changes under the worker's hands is exported again at once."""
_FEED_WAIT: Final = 3.0
"""Seconds an analysis waits for the feed, after a start, before it goes without uniqueness."""
_TICK: Final = 1.0
"""Seconds after which a thread that has nothing to do looks again."""
_BACKOFF_MAX: Final = 10.0
_REFUSED_WAIT: Final = 30.0
_LASTING: Final = (400, 413, 422)
"""The refusals that another try does not change."""
_SHARE: Final = 8
"""How many sessions a job analyses, when there is no end to them, before it measures one."""
_DISK_WAIT: Final = 10.0
"""Seconds to wait when the work directory takes no more."""
_STATS_PAUSE: Final = 60.0
_LATE_PAUSE: Final = 600.0
"""Seconds between two computations of the statistics for sessions that were measured late."""
_EXPIRY: Final = 60.0
_SUMMARY: Final = 300.0
_TOUCH: Final = 600.0
"""Seconds between two touches of the work directory."""
_STOP_TIME: Final = 8.0
"""Seconds for the threads to end: a container is killed after ten."""


@dataclass(frozen=True, slots=True)
class Settings:
    """How a worker runs."""

    server: Server
    state_dir: Path | None = None
    work_dir: Path | None = None
    jobs: int = 2
    """Bundles analysed at once in the fast lane; the slow lane has one more."""
    memory: int = 2048 * MIB
    """Address space of the slow lane's process, 0 for no limit."""
    fast_memory: int = 1024 * MIB
    max_bundle: int = 128 * MIB
    fast_bundle: int = 8 * MIB
    timeout: float = 60.0
    """Seconds for one bundle in the slow lane."""
    fast_timeout: float = FAST_TIMEOUT
    label: str = "Nunchi research dataset"
    origin: str = "opt-in"
    wait: float = 20.0
    """Seconds of a long poll."""
    again: float = 60.0
    """Seconds after which the pending list is read from its start again."""
    patience: float = 900.0
    """Seconds that a bundle without a payload is left alone."""
    poll_pause: float = 0.25
    """Seconds between two requests for the pending list, which the server reads as a whole."""
    feed_pause: float = 5.0
    """Seconds between two requests for the feed: nobody waits for it."""
    give_up: float = float("inf")
    """Seconds for which the server may be away (``_Gate.silence``) before the worker ends."""
    databases: Mapping[str, str] = field(default_factory=dict)
    """The databases that hold a copy of the index, ``clickhouse`` or ``postgres``, by their URLs
    (``mirror.open_store``)."""


def described(error: BaseException) -> str:
    """An exception by its type and place: its message may hold what must not be logged."""
    frames = traceback.extract_tb(error.__traceback__)
    place = f" at {Path(frames[-1].filename).name}:{frames[-1].lineno}" if frames else ""
    return f"{type(error).__name__}{place}"


class _NoRoom(Exception):
    """A bundle cannot be analysed on this machine now, for want of room as a rule."""

    def __init__(self, errno: int | None) -> None:
        super().__init__("no room" if errno is None else os.strerror(errno))


class _Gate:
    """Keeps everybody from the server once it could not answer, until it has answered a request
    that concerns no bundle (``Worker._ask``). So whenever a bundle is tried, the server has
    answered since it failed with that bundle, and what it fails with again and again is to blame.

    The server is asked after a pause, or when it said. The pause doubles from one failure to the
    next, until something else than the list of what is pending has worked: a server that answers
    nothing but that is tried ever more slowly."""

    def __init__(self, stop: threading.Event) -> None:
        self._stop = stop
        self._changed = threading.Condition()
        self._closed = False
        self._failures = 0  # in a row
        self._count = 0  # of all of them
        self._ask_at = 0.0
        self._silent_since = 0.0  # when it closed, or when the server was last heard of since

    @property
    def silence(self) -> float:
        """For how many seconds the gate has been closed without a sign of the server: 0 while it
        is open, and so for a server that answers the asking and fails at everything else. The time
        for which the server asks to be left alone does not count. Whatever comes of a connection
        is a sign, also a refusal, an overload and no answer in time: only a server that cannot be
        connected to (``Unreachable``) gives none."""
        with self._changed:
            if not self._closed:
                return 0.0
            return max(0.0, time.monotonic() - self._silent_since)

    @property
    def open(self) -> bool:
        with self._changed:
            return not self._closed

    @property
    def count(self) -> int:
        """How often the server has failed: to be read before a request, whose answer says nothing
        if it has failed since."""
        with self._changed:
            return self._count

    def failed(self, error: Unavailable) -> None:
        with self._changed:
            self._count += 1
            first = False
            if self._closed:  # another thread found out before
                if error.retry_after is not None:
                    self._ask_at = max(self._ask_at, time.monotonic() + error.retry_after)
                self._sign(error)
            else:
                self._closed, self._silent_since = True, time.monotonic()
                first = self._failures == 0
                self._pause(error)
                self._changed.notify_all()
        if first and not self._stop.is_set():
            log.warning("the capture server is not available (%s); trying again", error)

    def _pause(self, error: Unavailable) -> None:
        self._failures += 1
        delay = error.retry_after
        if delay is None:
            delay = min(0.5 * 2 ** min(self._failures - 1, 10), _BACKOFF_MAX)
        # A Retry-After that another request got stands, whatever the asking got.
        self._ask_at = max(self._ask_at, time.monotonic() + max(delay, 0.25))
        self._sign(error)

    def _sign(self, error: Unavailable) -> None:
        """Counts the silence anew from a failure that is a sign of the server: any but the one
        to connect to it."""
        if error.retry_after is not None:  # it is there, and is silent because it said so
            self._silent_since = self._ask_at
        elif not isinstance(error, Unreachable):  # something took the connection
            self._silent_since = max(self._silent_since, time.monotonic())

    def check(self) -> None:
        """Has the server asked at once whether it is there, as after a failure, but without
        holding anything against it: a request broke off, which may have been the bundle's
        trouble, or the server's end."""
        with self._changed:
            if not self._closed:
                self._closed, self._ask_at = True, time.monotonic()
                self._silent_since = self._ask_at
                self._count += 1
                self._changed.notify_all()

    def worked(self, count: int) -> None:
        """The server did something that it was asked for when it had failed ``count`` times."""
        with self._changed:
            if count != self._count:
                return
            before, self._failures = self._failures, 0
        if before:
            log.info("the capture server is available again")

    def wait(self) -> bool:
        """Waits until the gate is open; ``False`` when the worker stops."""
        with self._changed:
            while self._closed and not self._stop.is_set():
                self._changed.wait(0.5)
        return not self._stop.is_set()

    def to_ask(self) -> int | None:
        """The ``count``, when the server is to be asked whether it is there."""
        with self._changed:
            due = self._closed and time.monotonic() >= self._ask_at
            return self._count if due else None

    def wait_to_ask(self) -> int | None:
        """``to_ask``, when that is; ``None`` when the worker stops."""
        while not self._stop.is_set():
            count = self.to_ask()
            if count is not None:
                return count
            with self._changed:
                left = self._ask_at - time.monotonic() if self._closed else 0.5
                self._changed.wait(min(max(left, 0.01), 0.5))
        return None

    def asked(self, count: int, error: Unavailable | None) -> None:
        """What became of the asking, which began when the server had failed ``count`` times."""
        first = False
        with self._changed:
            if error is not None:
                first = self._failures == 0  # it was closed by ``check``
                self._pause(error)
            else:
                # It is there, also when it has failed again meanwhile.
                self._silent_since = max(self._silent_since, time.monotonic())
                if count == self._count:
                    self._closed = False
                    self._changed.notify_all()
        if first and not self._stop.is_set():
            log.warning("the capture server is not available (%s); trying again", error)


class _Exports:
    """Leaves the exports alone once the server failed at one (``ExportFailed``), for a time that
    doubles until it has exported another."""

    def __init__(self, stop: threading.Event) -> None:
        self._stop = stop
        self._lock = threading.Lock()
        self._until = 0.0
        self._failures = 0
        self._worked_at = float("-inf")

    @property
    def worked_at(self) -> float:
        """When a bundle was exported last."""
        with self._lock:
            return self._worked_at

    @property
    def up(self) -> bool:
        with self._lock:
            return self._failures == 0

    def failed(self, error: ExportFailed) -> None:
        with self._lock:
            now, first = time.monotonic(), False
            if now >= self._until:  # else another thread has just found out
                self._failures += 1
                first = self._failures == 1
            delay = min(0.5 * 2 ** min(self._failures - 1, 10), _BACKOFF_MAX)
            self._until = max(self._until, now + delay)
        if first and not self._stop.is_set():
            log.warning("the export of bundles is not available (%s); trying again", error)

    def worked(self) -> None:
        with self._lock:
            self._worked_at = now = time.monotonic()
            if now < self._until:  # this was asked before the server failed
                return
            before, self._failures = self._failures, 0
        if before:
            log.info("the export of bundles is available again")

    def wait(self) -> bool:
        """Waits until the next export; ``False`` when the worker stops."""
        while not self._stop.is_set():
            with self._lock:
                left = self._until - time.monotonic()
            if left <= 0:
                return True
            self._stop.wait(min(left, 0.5))
        return False


@dataclass(slots=True)
class _Counts:
    analysed: int = 0
    failed: int = 0


class Worker:
    """The analysis worker. ``run`` returns when ``stop`` was called."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._stop = threading.Event()
        self._gate = _Gate(self._stop)
        self._exports = _Exports(self._stop)
        self._backlog = Backlog()
        self._stores: list[Store] = []
        try:
            for name, url in settings.databases.items():
                self._stores.append(open_store(name, url))
            self._dataset = Dataset(
                settings.state_dir,
                origin=settings.origin,
                label=settings.label,
                mirrors=[store.name for store in self._stores],
            )
        except BaseException:
            for store in self._stores:
                store.close()
            raise
        try:
            self._work = WorkDir(settings.work_dir)
        except BaseException:
            self._dataset.close()
            raise
        self._clients: list[AdminClient] = []
        self._threads: list[threading.Thread] = []
        self._counts = _Counts()
        self._lock = threading.Lock()
        self._refused_at = float("-inf")
        self._no_room_at = float("-inf")
        self._rooms = 0  # bundles that found room in the work directory
        self._misses = 0  # and that found none
        self._failed = False

    # ── Life ────────────────────────────────────────────────────────────────────────────────────

    def stop(self) -> None:
        """Ends ``run``. Safe in a signal handler."""
        self._stop.set()

    def run(self) -> int:
        """Works until ``stop`` is called. Returns the exit status: 0, or 1 when the worker cannot
        go on."""
        self._thread("ask", self._ask)
        self._thread("poll", self._poll)
        self._thread("feed", self._feed)
        self._thread("stats", self._stats)
        for number in range(1, self._settings.jobs + 1):
            self._thread(f"job {number}", self._job, Lane.FAST)
        self._thread("slow job", self._job, Lane.SLOW)
        for store in self._stores:
            mirror = Mirror(self._dataset, store, self._stop)
            thread = threading.Thread(target=mirror.run, name=store.name, daemon=True)
            self._threads.append(thread)
            thread.start()
        log.info("analysing the bundles of the capture server")
        summary = touched = time.monotonic()
        try:
            while not self._stop.wait(1.0):
                now = time.monotonic()
                if now - summary >= _SUMMARY:
                    summary = now
                    self._summary()
                if now - touched >= _TOUCH:
                    touched = now
                    self._work.touch()
                silence = self._gate.silence
                if silence > self._settings.give_up:
                    log.error("no connection to the capture server for %.0f seconds", silence)
                    self._failed = True
                    break
        finally:
            self._shut()
        return 1 if self._failed else 0

    def _thread(self, name: str, work: Callable[..., None], *arguments: object) -> None:
        client = AdminClient(self._settings.server)
        self._clients.append(client)
        thread = threading.Thread(
            target=self._guarded, args=(name, work, client, *arguments), name=name, daemon=True
        )
        self._threads.append(thread)
        thread.start()

    def _guarded(
        self, name: str, work: Callable[..., None], client: AdminClient, *arguments: object
    ) -> None:
        """Runs a loop, again after an error: none may end for good while the others go on."""
        while not self._stop.is_set():
            try:
                work(client, *arguments)
            except sqlite3.Error as error:
                if not self._stop.is_set():
                    log.error("the dataset index cannot be used: %s", described(error))
                    self._failed = True
                    self._stop.set()
            except Exception as error:
                if not self._stop.is_set():
                    log.error("%s failed: %s", name, described(error))
                    self._stop.wait(5.0)

    def _shut(self) -> None:
        self._stop.set()
        self._backlog.close()
        for client in self._clients:
            client.abort()
        deadline = time.monotonic() + _STOP_TIME
        for thread in self._threads:
            # A request that cannot be interrupted (Windows) ends with the process.
            patience = 1.0 if thread.name in ("ask", "poll", "feed") else _STOP_TIME
            thread.join(max(0.0, min(deadline - time.monotonic(), patience)))
        for store in self._stores:
            with contextlib.suppress(Exception):
                store.close()
        self._dataset.close()
        self._work.close()
        self._summary()
        log.info("stopped")

    def _summary(self) -> None:
        with self._lock:
            counts, self._counts = self._counts, _Counts()
        waiting, to_measure = len(self._backlog), self._dataset.waiting()
        if counts.analysed or counts.failed or waiting or to_measure:
            log.info(
                "analysed %d bundles, could not analyse %d, %d wait; %d contributed sessions, "
                "%d to measure",
                counts.analysed,
                counts.failed,
                waiting,
                len(self._dataset),
                to_measure,
            )

    def _was_refused(self, what: str, error: Refused) -> None:
        """Says, now and then, that the server does not take the worker's requests."""
        with self._lock:
            now = time.monotonic()
            if now - self._refused_at < _REFUSED_WAIT:
                return
            self._refused_at = now
        hint = ": check the token and the certificates" if error.status in (401, 403) else ""
        log.error("the capture server refuses %s (%s)%s", what, error, hint)

    def _found_no_room(self) -> tuple[int, int]:
        """A bundle found no room in the work directory. Returns how many bundles found room so
        far, and how many none, this one among them."""
        with self._lock:
            self._misses += 1
            return self._rooms, self._misses

    def _has_no_room(self, error: _NoRoom) -> None:
        """Says, now and then, that the work directory cannot be used, and waits a little: no
        bundle fares better than this one."""
        with self._lock:
            now = time.monotonic()
            said = now - self._no_room_at < _REFUSED_WAIT
            if not said:
                self._no_room_at = now
        if not said:
            log.error("cannot work in the directory %s (%s)", self._work.path.parent, error)
        self._stop.wait(_DISK_WAIT / 2)

    def _failed_with(self, error: Unavailable, exports_up: bool) -> bool:
        """Leaves the server, or its exports, alone. Whether that counts whole against the bundle
        it failed with, as it does unless all the exports fail (``strike``)."""
        if isinstance(error, ExportFailed):
            self._exports.failed(error)
            return exports_up
        if isinstance(error, Interrupted):  # one bundle's trouble, or the server's end
            self._gate.check()
        else:
            self._gate.failed(error)
        return True

    # ── The way back ────────────────────────────────────────────────────────────────────────────

    def _ask(self, client: AdminClient) -> None:
        """Asks the server whether it is there, whenever it has failed, until it is."""
        while (count := self._gate.wait_to_ask()) is not None:
            self._ask_once(client, count)

    def _ask_once(self, client: AdminClient, count: int) -> None:
        error: Unavailable | None = None
        try:
            client.pending("", limit=1, wait=0)
        except Unavailable as unavailable:
            error = unavailable
        except Refused as refused:  # it does not let the worker in, for one: it is there
            self._was_refused("the pending list", refused)
            error = Unavailable(str(refused))
        self._gate.asked(count, error)

    # ── The pending list ────────────────────────────────────────────────────────────────────────

    def _poll(self, client: AdminClient) -> None:
        """Reads the list from its start, then what is sealed after that, and now and then from
        its start again, for what was passed over."""
        while self._gate.wait():
            try:
                self._read_list(client)
            except Unavailable as error:  # what was listed may be lost with the server's state
                self._gate.failed(error)
            except Refused as error:
                self._was_refused("the pending list", error)
                self._stop.wait(1.0 if error.status == 400 else _REFUSED_WAIT)

    def _read_list(self, client: AdminClient) -> None:
        cursor, wait, began = "", 0.0, time.monotonic()
        ended, due = False, began + 10 * self._settings.again
        while self._gate.wait():
            asked = time.monotonic()
            page = client.pending(cursor, limit=_PENDING_PAGE, wait=wait)
            for item in page.items:
                self._backlog.offer(item)
            now = time.monotonic()
            self._stop.wait(self._settings.poll_pause)
            if not page.items and not ended:  # a long list is not read all the time
                ended, due = True, began + max(self._settings.again, 20 * (now - began))
            if now >= due:
                return
            hasty = not page.items and wait and now - asked < 0.5
            if hasty or (page.items and page.next == cursor):
                self._stop.wait(1.0)  # the server does not wait, or does not go on
            cursor, wait = page.next, 0.0 if page.items else self._settings.wait

    # ── The feed ────────────────────────────────────────────────────────────────────────────────

    def _feed(self, client: AdminClient) -> None:
        while self._gate.wait():
            cursor = self._dataset.cursor
            wait = self._settings.wait if self._dataset.ready.is_set() else 0.0
            count = self._gate.count
            try:
                page = client.feed(cursor, limit=_FEED_PAGE, wait=wait)
            except Unavailable as error:
                self._gate.failed(error)
                self._dataset.ready.clear()  # what happened meanwhile comes first
                continue
            except Refused as error:
                if error.status in (400, 410) and cursor:
                    log.info("the capture server does not know the feed cursor: starting over")
                    self._dataset.reset()
                else:
                    self._dataset.ready.clear()
                    self._was_refused("the bundle feed", error)
                    self._stop.wait(_REFUSED_WAIT)
                continue
            self._gate.worked(count)
            if page.items or page.next != cursor:
                self._dataset.apply(page.items, page.next)
            if len(page.items) < _FEED_PAGE:
                self._dataset.caught_up()
                self._stop.wait(self._settings.feed_pause)

    # ── The analysis ────────────────────────────────────────────────────────────────────────────

    def _job(self, client: AdminClient, lane: Lane) -> None:
        memory = self._settings.memory
        if lane is Lane.FAST and memory:
            memory = min(memory, self._settings.fast_memory)
        sandbox = Sandbox(memory, self._stop.is_set)
        served = 0
        try:
            if lane is Lane.FAST:
                sandbox.start()
            while self._gate.wait() and self._exports.wait():
                if not self._gate.open:  # any more
                    continue
                # A visitor's session first, but for one of _SHARE; a contributed one when nobody
                # waits; and with neither, whatever comes.
                item = self._backlog.take(lane, 0.0) if served < _SHARE else None
                if item is None:
                    served = 0
                    sid = self._dataset.take_due(lane)
                    if sid is not None:
                        self._measure(sid, lane, client, sandbox)
                        continue
                    item = self._backlog.take(lane, _TICK)
                    if item is not None and not self._gate.open:  # any more
                        self._backlog.later(item, 0.0)
                        continue
                if item is not None:
                    served += 1
                    self._analyse(item, lane, client, sandbox)
        finally:
            sandbox.close()

    def _analyse(self, item: Pending, lane: Lane, client: AdminClient, sandbox: Sandbox) -> None:
        """Analyses a session of the pending list, and settles what becomes of it."""
        up, started = self._exports.up, time.monotonic()
        early = self._backlog.has_waited(item)
        try:
            inputs = self._examine(item.sid, lane, client, sandbox, early=early)
        except Stopped:
            return
        except Early:
            self._backlog.wait_for_payload(item, self._settings.patience)
            return
        except Unavailable as error:
            if self._stop.is_set():  # it was the worker that broke the request off
                return
            exported = self._exports.worked_at
            up = self._failed_with(error, up)
            if self._backlog.interrupted(item, up=up, exported=exported):
                self._given_up(item, "the server fails with it", PARK_SHORT)
            return
        except Refused as error:
            if error.status == 404:  # deleted meanwhile
                self._dataset.forget(item.sid)
                self._backlog.done(item)
            elif error.status == 409:  # it keeps changing; the pending list names it again
                self._backlog.later(item, 2.0)
            elif error.status in (401, 403, 421):
                self._was_refused("an analysis", error)
                self._backlog.later(item, _REFUSED_WAIT)
                self._stop.wait(1.0)
            else:
                lasting = error.status in _LASTING
                self._given_up(item, f"refused, {error}", PARK_LONG if lasting else PARK_SHORT)
            return
        except _NoRoom as error:
            self._found_no_room()
            if self._backlog.no_room(item, _DISK_WAIT):
                self._given_up(item, "no room for its bundle", PARK_SHORT)
            self._has_no_room(error)
            return
        except TooLarge:
            if lane is Lane.FAST:
                self._backlog.slow(item)
            else:
                self._given_up(item, "too large", PARK_LONG)
            return
        except Failed as error:
            if lane is Lane.FAST and error.transient:
                self._backlog.slow(item)
            else:
                self._given_up(item, error.reason, PARK_SHORT if error.transient else PARK_LONG)
            return
        except sqlite3.Error:
            raise
        except Exception as error:
            self._given_up(item, described(error), PARK_SHORT)
            return
        self._backlog.done(item, inputs)
        with self._lock:
            self._counts.analysed += 1
        log.debug("analysed %s in %.0f ms", item.sid, 1000 * (time.monotonic() - started))

    def _given_up(self, item: Pending, reason: str, seconds: float) -> None:
        delay = self._backlog.park(item, seconds)
        with self._lock:
            self._counts.failed += 1
        log.warning(
            "cannot analyse %s (%s): not trying again for %.0f minutes",
            item.sid,
            reason,
            delay / 60,
        )

    def _measure(self, sid: str, lane: Lane, client: AdminClient, sandbox: Sandbox) -> None:
        """Analyses a contributed session for the index alone."""
        up = self._exports.up
        try:
            self._examine(sid, lane, client, sandbox, upload=False)
        except Stopped:
            return
        except Unavailable as error:
            if self._stop.is_set():  # it was the worker that broke the request off
                return
            exported = self._exports.worked_at
            up = self._failed_with(error, up)
            self._dataset.interrupted(sid, _REFUSED_WAIT, up=up, exported=exported)
        except Refused as error:
            if error.status == 404:
                self._dataset.forget(sid)
            elif error.status in (401, 403, 421):
                self._was_refused("an export", error)
                self._dataset.postpone(sid, _REFUSED_WAIT)
                self._stop.wait(1.0)
            else:
                self._dataset.unmeasured(sid, lasting=error.status in _LASTING)
        except _NoRoom as error:
            rooms, misses = self._found_no_room()
            if self._dataset.no_room(sid, _DISK_WAIT, rooms=rooms, misses=misses):
                log.warning("cannot measure %s: no room for its bundle", sid)
            self._has_no_room(error)
        except TooLarge:
            if lane is Lane.FAST:
                self._dataset.unmeasured(sid, lane=Lane.SLOW)
            else:
                self._dataset.unmeasured(sid, lasting=True)
        except Failed as error:
            if lane is Lane.FAST and error.transient:
                self._dataset.unmeasured(sid, lane=Lane.SLOW)
            else:
                self._dataset.unmeasured(sid, own_fault=True, lasting=not error.transient)
        except sqlite3.Error:
            raise
        except Exception as error:
            log.error("cannot measure %s: %s", sid, described(error))
            self._dataset.unmeasured(sid)

    def _examine(
        self,
        sid: str,
        lane: Lane,
        client: AdminClient,
        sandbox: Sandbox,
        *,
        upload: bool = True,
        early: bool = True,
    ) -> str:
        """Exports the session's bundle, analyses it, and uploads the analysis, or only records
        it. Returns the digest of the inputs it analysed. ``early`` says whether a bundle without
        a payload is analysed, too."""
        limit, timeout = self._settings.max_bundle, self._settings.timeout
        if lane is Lane.FAST:
            limit = min(limit, self._settings.fast_bundle)
            timeout = self._settings.fast_timeout
        inputs, parts, record = "", {}, None
        values: Mapping[str, str] = {}
        anomalies: list[dict[str, Any]] = []
        for attempt in range(_CONFLICTS):
            if attempt and not self._gate.wait():  # it may have closed while one was analysed
                raise Stopped
            since = time.monotonic()
            with self._room() as folder:
                archive = folder / "bundle.tar"
                with archive.open("xb") as file:
                    count = self._gate.count
                    export = client.export(sid, file, limit=limit)
                self._gate.worked(count)
                self._exports.worked()
                what: dict[str, Any] = {
                    "session_id": sid,
                    "manifest": export.manifest,
                    "max_bytes": limit,
                    "timeout": timeout,
                }
                if not upload and self._dataset.unchanged(sid, export.inputs):
                    terms = sandbox.terms(archive, folder, **what)
                    self._dataset.renewed(sid, export.manifest, export.inputs, terms, since=since)
                    return export.inputs
                if record is not None and inputs == export.inputs:
                    # The same evidence. Until when it may be kept is said by the newest manifest.
                    terms = sandbox.terms(archive, folder, **what)
                    record = replace(record, retain_until=terms.retain_until, origin=terms.origin)
                else:
                    outcome = sandbox.analyse(archive, folder, **what, early=early)
                    inputs, record, values = export.inputs, outcome.record, outcome.values
                    parts = outcome.read() if upload else {}
                    anomalies = self._anomalies(outcome)
            measured = {"since": since, "values": values, "anomalies": anomalies}
            if not upload:
                self._dataset.measured(sid, [export.manifest], inputs, record, **measured)
                return inputs
            if not self._gate.wait():  # the server failed while the bundle was analysed
                raise Stopped
            upload_parts, count = self._parts(sid, parts, record), self._gate.count
            try:
                sealed = client.upload(sid, export.manifest, upload_parts)
            except Refused as error:
                if error.status == 409:  # the bundle changed: export again
                    continue
                raise
            self._gate.worked(count)
            self._dataset.measured(sid, [export.manifest, sealed], inputs, record, **measured)
            return inputs
        raise Refused(409, "bundle-changed")

    def _anomalies(self, outcome: Outcome) -> list[dict[str, Any]]:
        """The session's anomaly items, for a database that keeps them."""
        path = outcome.parts.get(ANOMALIES_PART)
        if not self._stores or path is None:
            return []
        items = json.loads(path.read_bytes())
        return items if isinstance(items, list) else []

    @contextlib.contextmanager
    def _room(self) -> Iterator[Path]:
        """A directory for one bundle. ``_NoRoom`` when it cannot be used for that, which is
        nothing that the server or the bundle has done."""
        try:
            with self._work.folder() as folder:
                yield folder
        except (OSError, Unwritable) as error:  # the client's other errors are its own
            raise _NoRoom(error.errno) from None
        except Failed as error:
            if error.reason == DISK:
                raise _NoRoom(None) from None
            raise
        with self._lock:
            self._rooms += 1

    def _parts(self, sid: str, parts: dict[str, bytes], record: Record) -> dict[str, bytes]:
        """The upload: everything at once, so that a report has all the layers or none."""
        uniqueness = self._dataset.uniqueness(sid, record, wait=_FEED_WAIT)
        upload = {**parts, UNIQUENESS_PART: canonical_bytes(uniqueness) + b"\n"}
        if sum(map(len, upload.values())) > MAX_UPLOAD:
            raise Refused(413, "too-large")
        return upload

    # ── The statistics ──────────────────────────────────────────────────────────────────────────

    def _stats(self, client: AdminClient) -> None:
        """Uploads the statistics of the last complete window when there is a new one, again when
        a session that they count leaves, and, less often, when one is measured that they lack."""
        expired = next_at = late_at = float("-inf")
        of: tuple[date, int] | None = None  # the window's last day, and the index it is of
        wanted: set[str] = set()  # the documents that the server does not have yet
        counted: set[str] = set()  # the sessions in those that it may have
        late = False  # whether they lack a session that was measured since
        while not self._stop.wait(_TICK):
            now = time.monotonic()
            if now - expired >= _EXPIRY:
                expired = now
                self._dataset.expire()
            to = datetime.now(UTC).date() - timedelta(days=1)
            late |= any(_within(day, to) for day in self._dataset.arrived())
            if not counted.isdisjoint(self._dataset.departed()):
                wanted = set(FINGERPRINTS)
            if not self._dataset.usable or not self._gate.open:
                continue
            if of != (to, self._dataset.generation) or (late and now >= late_at):
                of, wanted = (to, self._dataset.generation), set(FINGERPRINTS)
            if not wanted or now < next_at:
                continue
            started = time.monotonic()
            rows = self._dataset.rows()
            window = {
                row.observation.session_id
                for row in rows
                if _within(row.observation.observed_at.astimezone(UTC).date(), to)
            }
            counted |= window  # it is too late for the one that leaves from here
            documents = report_statistics(Population(rows, to), self._dataset.about)
            # Computing them must not be all that the worker does. How long the server takes to
            # store them does not matter.
            took = time.monotonic() - started
            next_at = started + max(_STATS_PAUSE, 20 * took)
            whole = wanted == set(FINGERPRINTS)
            if whole:
                late, late_at = False, started + _LATE_PAUSE
            named = dict(zip(FINGERPRINTS, documents, strict=True))
            wanted = self._upload_statistics(client, named, to, wanted)
            if whole and not wanted:
                counted = window

    def _upload_statistics(
        self, client: AdminClient, documents: Mapping[str, bytes], to: date, wanted: set[str]
    ) -> set[str]:
        """Uploads the ``wanted`` ones of the statistics of the window that ends with ``to``.
        Returns those that are to be tried again."""
        left, sent = set(wanted), []
        for fingerprint, document in documents.items():
            if fingerprint not in wanted:
                continue
            count = self._gate.count
            try:
                client.put_stats(document)
            except Unavailable as error:
                self._gate.failed(error)
                break
            except Refused as error:
                self._was_refused(f"the statistics of {fingerprint}", error)
                if error.status in _LASTING:
                    left.discard(fingerprint)
            else:
                self._gate.worked(count)
                left.discard(fingerprint)
                sent.append(fingerprint)
        if sent:
            log.info("uploaded the statistics of %s up to %s", ", ".join(sent), to)
        return left


def _within(day: date, to: date) -> bool:
    """Whether a day is in the window that ends with ``to``."""
    return to - timedelta(days=WINDOW_DAYS) < day <= to
