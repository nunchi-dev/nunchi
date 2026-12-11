"""The dataset index: what uniqueness and the statistics need of the contributed sessions.

It follows the bundle feed (docs/specs/server-api.md, "Bundle feed"), which says who contributes,
and holds nothing of anyone else: per contributed session its id and manifest digest, when and on
which system it was observed, and digests of its fingerprints and signals (``population.Row``).
First-party ids are kept as a keyed digest, whose key goes with the index: two sessions of one
browser are told to be that, and nothing more.

A session that is withdrawn or deleted is forgotten with the feed item that says so, its row
overwritten (``secure_delete``). One whose retention ended is forgotten by the clock, should the
feed not say it. When the feed's cursor expires, the whole index is forgotten and built anew from
the feed's start, so nothing stays that the server does not know any more. Nobody is compared
with the index before the worker has read the feed to its end, so what was withdrawn while it
was down counts for nothing either.

With a state directory the index is an SQLite file, so that a restart does not analyse every
contributed bundle again. Without one it lives in memory.
"""

from __future__ import annotations

import contextlib
import hashlib
import hmac
import json
import logging
import os
import secrets
import sqlite3
import threading
import time
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, Final

from nunchi_analysis.metrics import Observation
from nunchi_analysis.worker.backlog import Lane
from nunchi_analysis.worker.client import ConfigError, FeedItem
from nunchi_analysis.worker.population import LAYOUT, Population, Row, packed
from nunchi_analysis.worker.result import Record, parse_time

__all__ = ["ORIGINS", "Dataset"]

log = logging.getLogger(__name__)

ORIGINS: Final = {"opt-in": "visitor", "lab": "lab", "synthetic": "synthetic"}
"""The report's ``dataset.origin``, and the ``origin`` of the bundles it is made of: sessions of
another origin are never counted among them."""

_FILE: Final = "dataset.sqlite3"
_GRACE: Final = 10.0
"""Seconds before a contributed session is measured for the index alone: it is usually on the
pending list, too, and its analysis gives the same record."""
_RETRY: Final = 600.0
_ATTEMPTS: Final = 4
_STALE_MAX: Final = 60.0
_CURSOR_PAUSE: Final = 60.0

_SCHEMA: Final = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS session (
  sid TEXT PRIMARY KEY, manifest TEXT NOT NULL, inputs TEXT, stale INTEGER NOT NULL, retain REAL,
  observed TEXT, os TEXT, whole INTEGER, automation INTEGER, ids TEXT, vals BLOB, rules BLOB
) WITHOUT ROWID;
"""


@dataclass(slots=True)
class _Session:
    """A contributed session. ``same`` are the manifests of the evidence that ``row`` is of."""

    manifest: str
    inputs: str | None = None
    row: Row | None = None
    retain: float | None = None
    same: frozenset[str] = frozenset()


@dataclass(slots=True)
class _Due:
    """A contributed session that is to be measured."""

    at: float
    attempts: int = 0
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
    ) -> None:
        if origin not in ORIGINS:
            raise ConfigError(f"the dataset origin must be one of {', '.join(ORIGINS)}")
        if not label:
            raise ConfigError("the dataset needs a label")
        self.about = {"label": label, "origin": origin}
        self.ready = threading.Event()
        """Set once the feed was read to its end."""
        self._max = max_sessions
        self._lock = threading.RLock()
        self._sessions: dict[str, _Session] = {}
        self._due: dict[str, _Due] = {}
        self._cursor = ""
        self._key = b""
        self._population: tuple[int, date, float, Population] | None = None
        self._version = 0  # of what is measured
        self._cost = 0.0  # seconds to build a population
        self._withdrawn: set[date] = set()
        self._written = float("-inf")  # when the cursor was
        self._full = False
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
        now = time.monotonic()
        for sid, manifest, inputs, stale, retain, observed, *rest in self._db.execute(
            "SELECT * FROM session"
        ):
            session = self._sessions[sid] = _Session(manifest, inputs, retain=retain)
            if observed is not None:
                session.row = _row(sid, observed, *rest)
                session.same = frozenset() if stale else frozenset({manifest})
            if stale:
                self._due[sid] = _Due(now)

    def _start(self, about: str) -> None:
        """Begins an empty index, with a key of its own."""
        self._key = secrets.token_bytes(32)
        with self._transaction():
            self._db.execute("DELETE FROM session")
            self._db.execute("DELETE FROM meta")
            self._db.executemany(
                "INSERT INTO meta VALUES (?, ?)", [("about", about), ("key", self._key.hex())]
            )
        self._cursor = ""
        self._sessions.clear()
        self._due.clear()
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
        session.manifest, session.same = manifest, frozenset()
        self._due[sid] = _Due(time.monotonic() + _GRACE)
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
        self._db.execute("DELETE FROM session WHERE sid = ?", (sid,))
        if session is None:
            return
        self._full = False
        if session.row is not None:
            at = session.row.observation.observed_at.astimezone(UTC).date()
            if session.retain is None or time.time() < session.retain:
                self._withdrawn.add(at)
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

    def withdrawn(self) -> set[date]:
        """The days of the sessions that were withdrawn, or deleted before their time, since
        this was last asked."""
        with self._lock:
            days, self._withdrawn = self._withdrawn, set()
            return days

    # ── Measuring ───────────────────────────────────────────────────────────────────────────────

    def take_due(self, lane: Lane) -> str | None:
        """A contributed session that is to be measured now, for ``measured``, ``unchanged``,
        ``unmeasured`` or ``forget``. It is given to nobody else for a while."""
        now = time.monotonic()
        with self._lock:
            found = [(due.at, sid) for sid, due in self._due.items() if due.lane is lane]
            if not found or min(found)[0] > now:
                return None
            sid = min(found)[1]
            self._due[sid].at = now + _RETRY
            return sid

    def waiting(self) -> int:
        """The contributed sessions that were not measured yet, nor tried."""
        with self._lock:
            return sum(1 for due in self._due.values() if due.attempts == 0)

    def unmeasured(self, sid: str, *, lane: Lane | None = None) -> None:
        """The session could not be measured: in another ``lane`` at once, else later."""
        with self._lock:
            due = self._due.get(sid)
            if due is None:
                return
            if lane is not None:
                due.lane, due.at = lane, time.monotonic()
                return
            due.attempts += 1
            due.at = time.monotonic() + _RETRY * 2**due.attempts
            if due.attempts >= _ATTEMPTS:  # until it is sealed again
                del self._due[sid]

    def postpone(self, sid: str, delay: float) -> None:
        """The server was not there: the session is to be measured later."""
        with self._lock:
            if sid in self._due:
                self._due[sid].at = time.monotonic() + delay

    def unchanged(self, sid: str, manifest: str, inputs: str) -> bool:
        """Whether the bundle with this manifest holds the evidence that was measured already."""
        with self._lock:
            session = self._sessions.get(sid)
            if session is None or session.row is None or session.inputs != inputs:
                return False
            with self._transaction():
                self._settle(sid, session, {manifest})
            return True

    def measured(self, sid: str, manifests: Iterable[str], inputs: str, record: Record) -> None:
        """The session's record, of the evidence with the digest ``inputs``, which the bundles
        with ``manifests`` hold, the latest last. It is kept if the session contributes."""
        with self._lock:
            session = self._sessions.get(sid)
            if session is None:
                return
            if ORIGINS[self.about["origin"]] != record.origin:
                self._due.pop(sid, None)
                return
            values, rules = packed(record)
            observed = parse_time(record.observed_at)
            session.inputs = inputs
            session.retain = (
                parse_time(record.retain_until).timestamp() if record.retain_until else None
            )
            ids = [self._blinded(stored_id) for stored_id in record.stored_ids]
            session.row = _row(
                sid,
                observed.isoformat(),
                record.os,
                record.full,
                record.automation,
                json.dumps(ids),
                values,
                rules,
            )
            self._version += 1
            with self._transaction():
                self._settle(sid, session, manifests)

    def _settle(self, sid: str, session: _Session, manifests: Iterable[str]) -> None:
        """The session's row is of the evidence that these manifests hold."""
        manifests = list(manifests)
        if not session.manifest or session.manifest in manifests:
            session.manifest = manifests[-1]
            session.same = frozenset(manifests)
            self._due.pop(sid, None)
        self._save(sid, session)  # else it was sealed again meanwhile, and stays due

    def _save(self, sid: str, session: _Session) -> None:
        values: list[Any] = [sid, session.manifest, session.inputs, sid in self._due]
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
        nothing of it (``Population.compare``). Waits up to ``wait`` seconds for the feed."""
        if not self.ready.wait(wait) or ORIGINS[self.about["origin"]] != record.origin:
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
