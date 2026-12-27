"""The dataset index: what uniqueness and the statistics need of the contributed sessions.

It follows the bundle feed (docs/specs/server-api.md, "Bundle feed"), which says who contributes,
and holds nothing of anyone else: per contributed session its id and manifest digest, when and on
which system it was observed, and digests of its fingerprints and signals (``population.Row``).
First-party ids are kept as a keyed digest, whose key goes with the index: two sessions of one
browser are told to be that, and nothing more.

A session that is withdrawn or deleted is forgotten with the feed item that says so, its row
overwritten (``secure_delete``). One whose retention ended is forgotten by the clock, should the
feed not say it. When the feed's cursor expires, the whole index is forgotten and built anew from
the feed's start, so nothing stays that the server does not know any more.

The index says nothing of anybody before it is ``usable``. The worker has then read the feed to
its end, so what was withdrawn while it was down counts for nothing; and every contributed
session that the feed had named by then was measured, or given up on, so that no figure is of a
part of the dataset. The same holds when the feed can be read again after it could not.

With a state directory the index is an SQLite file, so that a restart does not analyse every
contributed bundle again. Without one it lives in memory.

The index can be copied to databases (``nunchi_analysis.worker.mirror``). What each of them is to
be told, that a session is in, that it is out, that its retention changed or that everything is
gone, waits in the ``outbox`` table, written in the same transaction as the change of the index,
until the database took it: a database that is away is told later, after a restart, too. A
session that is to be put into ClickHouse is there with the values of its signals meanwhile; what
the index forgets of it is overwritten there as well.
"""

from __future__ import annotations

import contextlib
import hashlib
import heapq
import hmac
import itertools
import json
import logging
import os
import secrets
import sqlite3
import threading
import time
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, Final

from nunchi_analysis.metrics import Observation
from nunchi_analysis.worker.backlog import Lane, strike
from nunchi_analysis.worker.client import ConfigError, FeedItem
from nunchi_analysis.worker.population import LAYOUT, Population, Row, packed
from nunchi_analysis.worker.result import Record, parse_time
from nunchi_analysis.worker.sandbox import Terms

__all__ = ["MAX_OUTBOX", "ORIGINS", "Dataset", "Message"]

log = logging.getLogger(__name__)

ORIGINS: Final = {"opt-in": "visitor", "lab": "lab", "synthetic": "synthetic"}
"""The report's ``dataset.origin``, and the ``origin`` of the bundles it is made of: sessions of
another origin are never counted among them."""

_FILE: Final = "dataset.sqlite3"
_GRACE: Final = 10.0
"""Seconds before a contributed session is measured for the index alone: it is usually on the
pending list, too, and its analysis gives the same record."""
_RETRY: Final = 660.0
"""Seconds before a session that could not be measured is tried again. They double with each try, so
that the third comes more than ``_TRIED_FOR`` after the first, up to ``_RETRY_MAX``."""
_RETRY_MAX: Final = 6 * 3600.0
_STRIKES: Final = 3
"""How often the server may fail with a session, or the work directory, before that counts as an
attempt to measure it."""
_TRIES: Final = 3
_TRIED_FOR: Final = 1800.0
"""How often, and for how many seconds, a session is tried in vain before the index waits for it
no more, when that may be anybody's fault."""
_SLOW_AWAITED: Final = 20
"""Contributed sessions that the fast lane gives up, and that the index waits for all the same: the
slow lane may need a minute for each, and anyone may contribute any number of them."""
_STALE_MAX: Final = 60.0
_CURSOR_PAUSE: Final = 60.0

_DUE, _GIVEN_UP, _CROWDED = 1, 2, 3
"""What the file has in ``stale`` for a session that is to be measured: not given up, given up, or
given up for want of room. 0 for the others."""
_SCHEMA: Final = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS session (
  sid TEXT PRIMARY KEY, manifest TEXT NOT NULL, inputs TEXT, stale INTEGER NOT NULL, retain REAL,
  observed TEXT, os TEXT, whole INTEGER, automation INTEGER, ids TEXT, vals BLOB, rules BLOB
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY, store TEXT NOT NULL, sid TEXT NOT NULL, op TEXT NOT NULL, payload TEXT
);
CREATE INDEX IF NOT EXISTS outbox_of ON outbox (store, sid);
"""
KEEPS_VALUES: Final = frozenset({"clickhouse"})
"""The databases that are given the values of a session's signals; the others are given none."""
MAX_OUTBOX: Final = 20_000
"""Sessions that may wait to be put into one database. Beyond them a new one waits for nothing:
the database lacks it until it is measured again. What is to be taken out always waits."""


@dataclass(frozen=True, slots=True)
class Message:
    """What a database is to be told (``Dataset.outbox``).

    ``op`` is ``put`` (``payload`` is the session, ``Dataset.measured``; ``again`` says whether the
    database may hold it already, and only those in ``KEEPS_VALUES`` get its ``values``), ``drop``,
    ``retain`` (``payload`` is ``{"retainUntil": ...}``) or ``clear`` (everything is gone, ``sid``
    is empty). A message is not changed once it waits: one that is being sent is taken out after
    it, whatever came meanwhile."""

    seq: int
    sid: str
    op: str
    payload: dict[str, Any] | None


@dataclass(slots=True)
class _Session:
    """A contributed session: ``manifest`` is the newest that is known of it, and ``row`` what
    was measured, of the evidence with the digest ``inputs``, which the bundles with the manifests
    ``same`` hold. ``known`` is when the newest of this came to be known: a bundle exported later
    is as new."""

    manifest: str
    inputs: str | None = None
    row: Row | None = None
    retain: float | None = None
    same: frozenset[str] = frozenset()
    known: float = 0.0


@dataclass(slots=True)
class _Due:
    """A contributed session that is to be measured. ``failed`` is when that went wrong first, and
    ``given_up`` whether the index waits for it no more.

    ``struck`` is when the server failed with it last, and ``alone`` whether it exported another
    bundle between two such failures. ``cramped`` counts how often there was no room for it, and
    ``cramped_alone`` how often the other bundles had fared better since. ``tally`` is how many
    bundles had found room, and how many none, when it found none last."""

    at: float
    attempts: int = 0
    failed: float | None = None
    given_up: bool = False
    strikes: float = 0.0
    struck: float | None = None
    alone: bool = False
    cramped: int = 0
    cramped_alone: int = 0
    tally: tuple[int, int] | None = None
    lane: Lane = field(default=Lane.FAST)


class Dataset:
    """The contributed sessions. Safe for several threads."""

    def __init__(
        self,
        directory: Path | None = None,
        *,
        origin: str = "opt-in",
        label: str = "Nunchi research dataset",
        max_sessions: int = 100_000,
        mirrors: Sequence[str] = (),
    ) -> None:
        if origin not in ORIGINS:
            raise ConfigError(f"the dataset origin must be one of {', '.join(ORIGINS)}")
        if not label:
            raise ConfigError("the dataset needs a label")
        self.about = {"label": label, "origin": origin}
        self.ready = threading.Event()
        """Set while the index holds all that the feed said (``caught_up``)."""
        self.generation = 0
        """Counts how often the index was begun anew."""
        self._max = max_sessions
        self._lock = threading.RLock()
        self._sessions: dict[str, _Session] = {}
        self._due: dict[str, _Due] = {}
        self._queues: dict[tuple[Lane, bool], list[tuple[float, str]]] = {
            (lane, given_up): [] for lane in Lane for given_up in (False, True)
        }
        # Heaps of when who is due. An entry that is not as ``_due`` has it is out of date.
        self._awaited: set[str] | None = None
        # The sessions that must be measured for the index to be whole: not known at first.
        self._slow = 0  # how many of them the fast lane gave up
        self._crowded: set[str] = set()  # who was given up for want of room, and is still due
        self._cursor = ""
        self._key = b""
        self._population: tuple[int, date, float, Population] | None = None
        self._version = 0  # of what is measured
        self._cost = 0.0  # seconds to build a population
        self._departed: set[str] = set()
        self._arrived: set[date] = set()
        self._written = float("-inf")  # when the cursor was
        self._full = False
        self._mirrors = tuple(mirrors)
        self._outbox_full: set[str] = set()
        self._db = self._open(directory)
        self._load()

    # ── Storage ─────────────────────────────────────────────────────────────────────────────────

    def _open(self, directory: Path | None) -> sqlite3.Connection:
        if directory is None:
            return self._connect(":memory:")
        file = directory / _FILE
        try:
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.close(os.open(file, os.O_CREAT | os.O_RDWR, 0o600))
        except OSError as error:
            raise ConfigError(f"the state directory cannot be used: {error}") from None
        try:
            return self._connect(str(file))
        except sqlite3.DatabaseError as error:
            code = getattr(error, "sqlite_errorcode", 0) & 0xFF
            if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                raise ConfigError(f"another worker uses the state directory {directory}") from None
        log.warning("the dataset index is damaged: building it anew")
        try:
            file.unlink()
            file.with_name(f"{_FILE}-journal").unlink(missing_ok=True)
            return self._connect(str(file))
        except (OSError, sqlite3.DatabaseError) as error:
            raise ConfigError(f"the dataset index cannot be used: {error}") from None

    def _connect(self, name: str) -> sqlite3.Connection:
        db = sqlite3.connect(name, isolation_level=None, check_same_thread=False, timeout=5.0)
        try:
            # What is deleted is overwritten, also in the journal, which is truncated.
            db.execute("PRAGMA locking_mode = EXCLUSIVE")
            db.execute("PRAGMA secure_delete = ON")
            db.execute("PRAGMA journal_mode = TRUNCATE")
            db.execute("PRAGMA temp_store = MEMORY")
            db.execute("BEGIN EXCLUSIVE")
            db.execute("COMMIT")
            if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise sqlite3.DatabaseError("the file is damaged")
            db.executescript(_SCHEMA)
        except BaseException:
            db.close()
            raise
        return db

    @contextlib.contextmanager
    def _transaction(self) -> Iterator[None]:
        self._db.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        self._db.execute("COMMIT")

    def _load(self) -> None:
        """Takes over what the file holds, if this version of the package wrote it."""
        meta = dict(self._db.execute("SELECT key, value FROM meta"))
        about = json.dumps([LAYOUT, self.about["origin"]])
        if meta.get("about") != about or "key" not in meta:
            self._start(about)
            return
        self._cursor, self._key = meta.get("cursor", ""), bytes.fromhex(meta["key"])
        marks = ", ".join("?" * len(self._mirrors))
        with self._transaction():  # a database that is no longer named is told nothing more
            self._db.execute(f"DELETE FROM outbox WHERE store NOT IN ({marks})", self._mirrors)
        now = time.monotonic()
        for sid, manifest, inputs, stale, retain, observed, *rest in self._db.execute(
            "SELECT * FROM session"
        ):
            session = _Session(manifest, inputs, retain=retain, known=now)
            self._sessions[sid] = session
            if observed is not None:
                session.row = _row(sid, observed, *rest)
                session.same = frozenset() if stale else frozenset({manifest})
            if stale:
                self._expect(sid, _Due(now, given_up=stale in (_GIVEN_UP, _CROWDED)))
                if stale == _CROWDED:
                    self._crowded.add(sid)

    def _start(self, about: str) -> None:
        """Begins an empty index, with a key of its own."""
        self._key = secrets.token_bytes(32)
        with self._transaction():
            self._db.execute("DELETE FROM session")
            self._db.execute("DELETE FROM meta")
            self._db.executemany(
                "INSERT INTO meta VALUES (?, ?)", [("about", about), ("key", self._key.hex())]
            )
            self._db.execute("DELETE FROM outbox")
            for store in self._mirrors:
                self._post(store, "", "clear", None)
        self._cursor = ""
        self._sessions.clear()
        self._due.clear()
        for queue in self._queues.values():
            queue.clear()
        self._awaited, self._slow = None, 0
        self._crowded.clear()
        self._departed.clear()
        self._arrived.clear()
        self.generation += 1
        self._forgot()

    def close(self) -> None:
        with self._lock:
            self._db.close()

    # ── The feed ────────────────────────────────────────────────────────────────────────────────

    @property
    def cursor(self) -> str:
        with self._lock:
            return self._cursor

    def __len__(self) -> int:
        with self._lock:
            return len(self._sessions)

    def apply(self, items: Sequence[FeedItem], cursor: str) -> None:
        """Takes in a page of the feed, and the cursor behind it."""
        with self._lock:
            self._cursor = cursor
            joins = [item.type != "deleted" and item.contributes for item in items]
            changes = any(joins) or any(item.sid in self._sessions for item in items)
            if not changes and time.monotonic() - self._written < _CURSOR_PAUSE:
                # A visit that never contributed, as most do not, is not worth a write. After a
                # restart its items are read again.
                return
            with self._transaction():
                for item, joined in zip(items, joins, strict=True):
                    if joined:
                        self._contributes(item.sid, item.manifest)
                    else:
                        self._forget(item.sid)
                self._db.execute("INSERT OR REPLACE INTO meta VALUES ('cursor', ?)", (cursor,))
            self._written = time.monotonic()

    def caught_up(self) -> None:
        """The feed was read to its end. After a start, and when it could not be read for a
        while (``ready`` was cleared), this says which contributed sessions the index waits for:
        those that come later are no part of what it lacks."""
        with self._lock:
            if self.ready.is_set():
                return
            awaited = [sid for sid, due in self._due.items() if not due.given_up]
            slow = [sid for sid in awaited if self._due[sid].lane is Lane.SLOW]
            self._awaited = set(awaited) - set(slow[_SLOW_AWAITED:])
            self._slow = min(len(slow), _SLOW_AWAITED)
            if self._awaited:
                log.info("contributed sessions to measure first: %d", len(self._awaited))
            self.ready.set()

    @property
    def usable(self) -> bool:
        """Whether the index holds the whole dataset, so that its figures are right."""
        with self._lock:
            return self.ready.is_set() and self._awaited is not None and not self._awaited

    def _await_no_more(self, sid: str) -> None:
        """The session was measured, is gone, or cannot be measured."""
        if self._awaited and sid in self._awaited:
            self._awaited.remove(sid)
            if not self._awaited:
                log.info("the dataset index is whole")

    def reset(self) -> None:
        """The server does not know the cursor: forgets everything."""
        with self._lock:
            self.ready.clear()
            self._start(json.dumps([LAYOUT, self.about["origin"]]))

    def _contributes(self, sid: str, manifest: str | None) -> None:
        session = self._sessions.get(sid)
        if session is None:
            if len(self._sessions) >= self._max:
                if not self._full:
                    log.error("the dataset index is full: new contributions are left out of it")
                self._full = True
                return
            session = self._sessions[sid] = _Session("")
        if manifest is None or manifest == session.manifest or manifest in session.same:
            if not session.manifest and manifest is None:  # no evidence yet
                self._save(sid, session)
            return
        now = time.monotonic()
        session.manifest, session.same, session.known = manifest, frozenset(), now
        due = self._due.get(sid)
        # Whoever is sealed again and again is measured all the same.
        self._expect(sid, _Due(now + _GRACE if due is None else min(due.at, now + _GRACE)))
        self._crowded.discard(sid)
        self._save(sid, session)

    def forget(self, sid: str) -> None:
        """The server does not have the session any more."""
        with self._lock:
            if sid in self._sessions:
                with self._transaction():
                    self._forget(sid)

    def _forget(self, sid: str) -> None:
        session = self._sessions.pop(sid, None)
        self._due.pop(sid, None)
        self._crowded.discard(sid)
        self._await_no_more(sid)
        self._db.execute("DELETE FROM session WHERE sid = ?", (sid,))
        if session is None:
            return
        self._tell(sid, "drop", None)
        self._full = False
        if session.row is not None:
            if session.retain is None or time.time() < session.retain:
                self._departed.add(sid)
            self._forgot()

    def _forgot(self) -> None:
        self._version += 1
        self._population = None  # it counts the session

    def expire(self) -> None:
        """Forgets the sessions whose retention ended a while ago."""
        limit = time.time() - 300
        with self._lock:
            old = [
                s for s, o in self._sessions.items() if o.retain is not None and o.retain < limit
            ]
            for sid in old:
                self.forget(sid)

    def departed(self) -> set[str]:
        """The sessions that were withdrawn, or deleted before their time, since this was last
        asked, of those that were measured."""
        with self._lock:
            gone, self._departed = self._departed, set()
            return gone

    def arrived(self) -> set[date]:
        """The days of the sessions that were measured since this was last asked."""
        with self._lock:
            days, self._arrived = self._arrived, set()
            return days

    # ── Measuring ───────────────────────────────────────────────────────────────────────────────

    def _expect(self, sid: str, due: _Due) -> None:
        """The session is to be measured when it is due."""
        self._due[sid] = due
        heapq.heappush(self._queues[due.lane, due.given_up], (due.at, sid))

    def take_due(self, lane: Lane) -> str | None:
        """A contributed session that is to be measured now, for ``measured``, ``renewed``,
        ``unmeasured``, ``postpone`` or the like. One that was given up comes after all others. It
        is given to nobody else for a while."""
        now = time.monotonic()
        with self._lock:
            for given_up in (False, True):
                queue = self._queues[lane, given_up]
                while queue:
                    at, sid = queue[0]
                    due = self._due.get(sid)
                    if due is not None and (due.lane, due.given_up, due.at) == (lane, given_up, at):
                        if at > now:
                            break
                        heapq.heappop(queue)
                        self._expect(sid, replace(due, at=now + _RETRY))
                        return sid
                    heapq.heappop(queue)  # out of date
            return None

    def waiting(self) -> int:
        """The contributed sessions that are to be measured."""
        with self._lock:
            return len(self._due)

    def unmeasured(
        self,
        sid: str,
        *,
        lane: Lane | None = None,
        own_fault: bool = False,
        lasting: bool = False,
    ) -> None:
        """The session could not be measured. It is to be, in another ``lane`` at once, or later,
        or, when that is ``lasting``, not before it is sealed again or the worker starts anew. The
        index waits for it no more when it is its ``own_fault``, or after ``_TRIES`` in
        ``_TRIED_FOR`` seconds."""
        with self._lock:
            self._unmeasured(sid, lane=lane, own_fault=own_fault, lasting=lasting)

    def _unmeasured(
        self,
        sid: str,
        *,
        lane: Lane | None = None,
        own_fault: bool = False,
        lasting: bool = False,
        crowded: bool = False,
    ) -> None:
        """As ``unmeasured``. A session given up is ``crowded`` when that was for want of room."""
        now = time.monotonic()
        with self._lock:
            due = self._due.get(sid)
            if due is None:
                return
            if lane is not None:
                self._expect(sid, replace(due, lane=lane, at=now))
                if self._awaited and sid in self._awaited:
                    self._slow += 1
                    if self._slow > _SLOW_AWAITED:
                        self._await_no_more(sid)
                return
            attempts = due.attempts + 1
            failed = now if due.failed is None else due.failed
            tried = attempts >= _TRIES and now - failed >= _TRIED_FOR
            given_up = due.given_up or own_fault or tried or lasting
            delay = min(_RETRY * 2 ** min(attempts - 1, 10), _RETRY_MAX)
            self._expect(
                sid,
                replace(due, attempts=attempts, failed=failed, given_up=given_up, at=now + delay),
            )
            # Who was given up for want of room stays counted so until it is measured, sealed
            # again, forgotten or given up for good: that the server failed with it once since
            # does not make room for it.
            newly_crowded = given_up and crowded and sid not in self._crowded
            if newly_crowded:
                self._crowded.add(sid)
            if given_up:
                self._await_no_more(sid)
                if not due.given_up or newly_crowded:
                    # A restart is not to wait for it either, nor to forget why it was given up.
                    with self._transaction():
                        self._save(sid, self._sessions[sid])
            if lasting:
                del self._due[sid]
                self._crowded.discard(sid)

    def postpone(self, sid: str, delay: float) -> None:
        """Nothing is known of the session: it is to be measured later."""
        with self._lock:
            due = self._due.get(sid)
            if due is not None:
                self._expect(sid, replace(due, at=time.monotonic() + delay))

    def interrupted(self, sid: str, delay: float, *, up: bool, exported: float) -> None:
        """The server failed with the session, which is to be measured later. From the third
        ``strike`` on that counts as an attempt. ``exported`` is when it exported a bundle last:
        if it did between two failures with this session, it is this session's own fault."""
        with self._lock:
            due = self._due.get(sid)
            if due is None:
                return
            now, struck = time.monotonic(), due.struck
            due = replace(
                due,
                alone=due.alone or (struck is not None and exported > struck),
                strikes=due.strikes + strike(up, exported, struck),
                struck=now,
                at=now + delay,
            )
            self._expect(sid, due)
            if due.strikes >= _STRIKES:
                self.unmeasured(sid, own_fault=due.alone)

    def no_room(self, sid: str, delay: float, *, rooms: int, misses: int) -> bool:
        """There is no room for the session's bundle, which is to be measured later: much later, as
        the result says, when that happens again and again. ``rooms`` counts the bundles that found
        room so far, and ``misses`` those that found none, this one among them.

        The first time never counts. Another counts against the session only when, since it found
        no room the time before, more of the other bundles found room than did not: that the
        directory takes them, but not this one. While it is full but for a moment now and then, most
        of them find none, and that is nobody's fault, however long it goes on and however few
        sessions there are.

        The index waits for the session until ``_STRIKES`` times count, and longer while it has
        measured no more sessions than it gave up for want of room: it is not to be whole when it
        holds next to nothing because the directory had none."""
        with self._lock:
            due = self._due.get(sid)
            if due is None:
                return False
            counts = False
            if due.tally is not None:
                found, missed = rooms - due.tally[0], misses - due.tally[1] - 1
                counts = found > missed
            now = time.monotonic()
            due = replace(
                due,
                cramped=due.cramped + 1,
                cramped_alone=due.cramped_alone + counts,
                tally=(rooms, misses),
            )
            its_own = due.cramped_alone >= _STRIKES
            much_later = due.cramped >= _STRIKES and (its_own or not counts)
            self._expect(sid, replace(due, at=now + (_RETRY if much_later else delay)))
            if its_own and (due.given_up or self._measured_more()):
                self._unmeasured(sid, own_fault=True, crowded=True)
            return much_later

    def _measured_more(self) -> bool:
        """Whether the index measured more sessions than it gave up for want of room."""
        rows = (session for session in self._sessions.values() if session.row is not None)
        return next(itertools.islice(rows, len(self._crowded), None), None) is not None

    def unchanged(self, sid: str, inputs: str) -> bool:
        """Whether the evidence with the digest ``inputs`` is what was measured of the session."""
        with self._lock:
            session = self._sessions.get(sid)
            return session is not None and session.row is not None and session.inputs == inputs

    def renewed(
        self, sid: str, manifest: str, inputs: str, terms: Terms, *, since: float | None = None
    ) -> None:
        """The session's bundle has another manifest, which says ``terms``, but holds the evidence
        that was measured (``unchanged``). Its export began at the time ``since``."""
        with self._lock:
            session = self._sessions.get(sid)
            if session is None or session.row is None or session.inputs != inputs:
                return
            self._await_no_more(sid)
            if self._newest(session, [manifest], since):
                retain = session.retain
                self._take(sid, session, [manifest], terms.origin, terms.retain_until)
                if session.row is not None and session.retain != retain:
                    with self._transaction():
                        self._tell(sid, "retain", {"retainUntil": terms.retain_until})

    def measured(
        self,
        sid: str,
        manifests: Iterable[str],
        inputs: str,
        record: Record,
        *,
        since: float | None = None,
        values: Mapping[str, str] | None = None,
        anomalies: Sequence[Mapping[str, Any]] | None = None,
    ) -> None:
        """The session's record, of the evidence with the digest ``inputs``, which the bundles
        with ``manifests`` hold, the latest last. Their export began at the time ``since``. The
        record is kept if the session contributes, unless there is one of a newer bundle.

        The databases are given the record, ``values`` (``result.Analysis.values``) and the
        session's ``anomalies`` (the items of ``result.ANOMALIES_PART``)."""
        with self._lock:
            session = self._sessions.get(sid)
            if session is None:
                return
            self._await_no_more(sid)
            manifests = list(manifests)
            newest = self._newest(session, manifests, since)
            if not newest and session.row is not None:
                return
            put = self._payload(sid, record, values or {}, anomalies or ())
            put["again"] = session.row is not None  # else the databases hold nothing of it
            values_of_row, rules = packed(record)
            observed = parse_time(record.observed_at)
            session.inputs = inputs
            ids = [self._blinded(stored_id) for stored_id in record.stored_ids]
            session.row = _row(
                sid,
                observed.isoformat(),
                record.os,
                record.full,
                record.automation,
                json.dumps(ids),
                values_of_row,
                rules,
            )
            self._version += 1
            self._take(
                sid,
                session,
                manifests if newest else [],
                record.origin,
                record.retain_until,
                put=put,
            )
            if session.row is not None:
                self._arrived.add(observed.date())

    def _newest(self, session: _Session, manifests: Sequence[str], since: float | None) -> bool:
        """Whether a bundle that was exported ``since`` then, and has one of these manifests, is
        as new as all that is known of the session: the feed named it last, or it was exported
        after the feed named, and the worker measured, whatever else there is. (Not at the same
        time: a clock may stand still for 16 ms.)"""
        if not session.manifest or session.manifest in manifests:
            return True
        return since is not None and since > session.known

    def _take(
        self,
        sid: str,
        session: _Session,
        manifests: Sequence[str],
        origin: str | None,
        retain_until: str | None,
        *,
        put: dict[str, Any] | None = None,
    ) -> None:
        """The session's row is of the evidence that the bundles with these manifests hold, which
        are the newest; with none, there is a newer one, and the session stays due. The databases
        are told to ``put`` the session in, or to drop it when it is no part of the dataset."""
        session.retain = parse_time(retain_until).timestamp() if retain_until else None
        if manifests:
            session.manifest, session.same = manifests[-1], frozenset(manifests)
            session.known = time.monotonic()
            self._due.pop(sid, None)
            self._crowded.discard(sid)
        dropped = False
        if ORIGINS[self.about["origin"]] != origin:  # it is no part of this dataset
            dropped = session.row is not None or put is not None
            session.row = None
            self._due.pop(sid, None)
            self._crowded.discard(sid)
            self._forgot()
        with self._transaction():
            self._save(sid, session)
            if dropped:
                self._tell(sid, "drop", None)
            elif put is not None:
                self._tell(
                    sid, "put", {**put, "manifest": session.manifest, "retainUntil": retain_until}
                )

    def _save(self, sid: str, session: _Session) -> None:
        due = self._due.get(sid)
        stale = 0 if due is None else _DUE if not due.given_up else _GIVEN_UP
        if stale == _GIVEN_UP and sid in self._crowded:
            stale = _CROWDED
        values: list[Any] = [sid, session.manifest, session.inputs, stale]
        values.append(session.retain)
        row = session.row
        if row is None:
            values += [None] * 7
        else:
            seen = row.observation
            ids = [i for i in (seen.stored_id, *seen.other_stored_ids) if i]
            values += [seen.observed_at.isoformat(), seen.os, seen.full, seen.automation]
            values += [json.dumps(ids), row.values, row.rules]
        marks = ", ".join("?" * len(values))
        self._db.execute(f"INSERT OR REPLACE INTO session VALUES ({marks})", values)

    def _blinded(self, stored_id: str) -> str:
        return hmac.new(self._key, stored_id.encode("utf-8"), hashlib.sha256).hexdigest()[:32]

    # ── The databases ───────────────────────────────────────────────────────────────────────────

    def _payload(
        self,
        sid: str,
        record: Record,
        values: Mapping[str, str],
        anomalies: Sequence[Mapping[str, Any]],
    ) -> dict[str, Any]:
        """What a database is given of a measured session."""
        return {
            "observedAt": record.observed_at,
            "os": record.os,
            "full": record.full,
            "automation": record.automation,
            "visitors": [self._blinded(stored_id) for stored_id in record.stored_ids],
            "fingerprints": dict(record.fingerprints),
            "signals": dict(record.signals),
            "values": {signal: values[signal] for signal in record.signals if signal in values},
            "rules": dict(record.rules),
            "anomalies": [dict(item) for item in anomalies if item.get("sessionId") == sid],
        }

    def _tell(self, sid: str, op: str, payload: dict[str, Any] | None) -> None:
        """Every database is to be told this of the session, after what it was told before. Within
        a transaction."""
        for store in self._mirrors:
            self._post(store, sid, op, payload)

    def _post(self, store: str, sid: str, op: str, payload: dict[str, Any] | None) -> None:
        # A put takes the place of all that the database has of the session, a drop takes it
        # out: what waits to be said before either of them need not be said.
        if op in ("put", "drop"):
            self._db.execute("DELETE FROM outbox WHERE store = ? AND sid = ?", (store, sid))
        else:
            self._db.execute(
                "DELETE FROM outbox WHERE store = ? AND sid = ? AND op = ?", (store, sid, op)
            )
        if op == "put":
            (waiting,) = self._db.execute(
                "SELECT count(*) FROM outbox WHERE store = ? AND op = 'put'", (store,)
            ).fetchone()
            if waiting >= MAX_OUTBOX:
                if store not in self._outbox_full:
                    log.error("%s takes nothing: new sessions are left out of it", store)
                self._outbox_full.add(store)
                return
            self._outbox_full.discard(store)
        if op == "put" and payload is not None and store not in KEEPS_VALUES:
            payload = {name: item for name, item in payload.items() if name != "values"}
        text = None if payload is None else json.dumps(payload, separators=(",", ":"))
        self._db.execute(
            "INSERT INTO outbox (store, sid, op, payload) VALUES (?, ?, ?, ?)",
            (store, sid, op, text),
        )

    def outbox(self, store: str, limit: int = 100) -> list[Message]:
        """What the database ``store`` is to be told first, in order."""
        with self._lock:
            rows = self._db.execute(
                "SELECT seq, sid, op, payload FROM outbox WHERE store = ? ORDER BY seq LIMIT ?",
                (store, limit),
            ).fetchall()
        return [
            Message(seq, sid, op, None if payload is None else json.loads(payload))
            for seq, sid, op, payload in rows
        ]

    def told(self, store: str, messages: Iterable[Message]) -> None:
        """The database ``store`` took these messages."""
        seqs = [(store, message.seq) for message in messages]
        with self._lock, self._transaction():
            self._db.executemany("DELETE FROM outbox WHERE store = ? AND seq = ?", seqs)

    def mirrored(self) -> set[str]:
        """The sessions that the databases may hold: those that were measured."""
        with self._lock:
            return {sid for sid, session in self._sessions.items() if session.row is not None}

    # ── Counting ────────────────────────────────────────────────────────────────────────────────

    def rows(self) -> list[Row]:
        with self._lock:
            return [session.row for session in self._sessions.values() if session.row is not None]

    def _counted(self, today: date) -> Population:
        """The browsers of the window that ends today. New contributions may be missing from it
        for a minute, or for as long as building it takes; a session that was forgotten is not
        in it."""
        with self._lock:
            kept = self._population
            if kept is not None and kept[1] == today:
                fresh = time.monotonic() - kept[2] < min(20 * self._cost, _STALE_MAX)
                if kept[0] == self._version or fresh:
                    return kept[3]
            version, rows = self._version, self.rows()
            started = time.monotonic()
            population = Population(rows, today)
            self._cost = time.monotonic() - started
            self._population = (version, today, time.monotonic(), population)
            return population

    def uniqueness(
        self, session_id: str, record: Record, *, wait: float = 0.0
    ) -> dict[str, Any] | None:
        """The visitor report's ``uniqueness`` of a session, or ``None`` when the dataset says
        nothing of it (``Population.compare``), or is not whole. Waits up to ``wait`` seconds for
        the feed."""
        if not self.ready.wait(wait) or not self.usable:
            return None
        if ORIGINS[self.about["origin"]] != record.origin:
            return None
        with self._lock:
            found = self._counted(datetime.now(UTC).date()).compare(
                record,
                session_id=session_id,
                stored_ids=[self._blinded(stored_id) for stored_id in record.stored_ids],
            )
        return None if found is None else {**found, "dataset": self.about}


def _row(
    sid: str,
    observed: str,
    system: str,
    whole: Any,
    automation: Any,
    ids: str,
    values: bytes,
    rules: bytes,
) -> Row:
    stored, *others = json.loads(ids) or [None]
    return Row(
        observation=Observation(
            session_id=sid,
            observed_at=parse_time(observed),
            stored_id=stored,
            other_stored_ids=tuple(others),
            os=system,
            automation=bool(automation),
            full=bool(whole),
        ),
        values=values,
        rules=rules,
    )
