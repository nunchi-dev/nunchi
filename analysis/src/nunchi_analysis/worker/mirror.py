"""Copies of the dataset index in ClickHouse and PostgreSQL (docs/adr/0009-analytical-storage.md).

Each is optional, and each holds the contributed sessions that the index holds, no more: what the
index forgets, because the session was withdrawn or deleted, its retention ended or the feed's
cursor expired, the databases are told to forget, too, before anything else they are told.

- ClickHouse has a row per session (``nunchi_sessions``: when, which system, its fingerprints and
  rule statuses) and a row per session and recorded signal (``nunchi_signals``: its L1 digest and
  ``value``, the normalized fields that the digest covers, as canonical JSON). It is written over
  its HTTP interface, so that nothing need be installed for it.
- PostgreSQL has the sessions (``nunchi_session``), their visitors by the index's keyed digest of
  their first-party ids (``nunchi_visitor``) and their anomaly items (``nunchi_anomaly``), and no
  signal value. It needs ``psycopg`` (the ``postgres`` extra, LGPL-3.0, with libpq).

What a deletion leaves on the database's disk, and for how long:

- ClickHouse writes the parts that held a session anew before the deletion counts as done
  (``mutations_sync = 2``) and removes the parts they replace ten seconds later. No session id is in
  the text of a query, so none is in its query log, text log or record of mutations.
- PostgreSQL writes the tables anew (``VACUUM FULL``) at once after a deletion, or within a minute
  of it when it wrote them less than a minute before, or when the worker starts again.
- What the file system does with the files that were removed, and what the WAL, a replica or a
  backup holds, is the operator's to bound.

Every database has an ``outbox`` in the index (``Dataset.outbox``); ``Mirror`` sends it there and,
while nothing waits, takes out what the database holds of sessions that the index does not (after
a restart with another state directory, say).
"""

from __future__ import annotations

import base64
import ipaddress
import json
import logging
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, Final, Protocol

from nunchi_analysis.worker.client import ConfigError
from nunchi_analysis.worker.dataset import Dataset, Message
from nunchi_analysis.worker.result import parse_time

__all__ = ["ClickHouse", "Mirror", "Postgres", "Store", "open_store"]

log = logging.getLogger(__name__)

_BATCH: Final = 200
_PAUSE: Final = 1.0
"""Seconds between two looks at an empty outbox."""
_BACKOFF_MAX: Final = 60.0
_RECONCILE: Final = 3600.0
"""Seconds between two comparisons of what a database holds with what the index holds."""
_TIMEOUT: Final = 60.0
_FOREVER: Final = datetime(2106, 1, 1, tzinfo=UTC)
"""ClickHouse's last ``DateTime``: when a session that has no retention is to go."""
_GRACE: Final = timedelta(days=1)
"""How long after its retention ended ClickHouse removes a session by itself, should the index
not have told it."""


class Store(Protocol):
    """A database that holds a copy of the index."""

    name: str

    def prepare(self) -> None:
        """Creates the tables that are missing."""

    def put(self, sessions: Mapping[str, Mapping[str, Any]]) -> None:
        """Puts these sessions in, in place of all that it holds of them."""

    def drop(self, sids: Sequence[str]) -> None:
        """Forgets these sessions, for good."""

    def retain(self, until: Mapping[str, str | None]) -> None:
        """These sessions are kept until another time."""

    def clear(self) -> None:
        """Forgets everything."""

    def sids(self) -> set[str]:
        """The sessions that it holds."""

    def settle(self) -> None:
        """Does what is left of earlier deletions, when it is due."""

    def close(self) -> None: ...


def _loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def _day(text: str) -> str:
    return parse_time(text).date().isoformat()


def _clickhouse_time(text: str) -> str:
    return parse_time(text).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]


def _expires(retain_until: str | None) -> str:
    at = _FOREVER if retain_until is None else min(parse_time(retain_until) + _GRACE, _FOREVER)
    return at.strftime("%Y-%m-%d %H:%M:%S")


class ClickHouse:
    """ClickHouse over HTTP(S): ``http(s)://user:password@host:8123/database``.

    No session id is written into the text of a query, which ClickHouse keeps in its query log, its
    text log and the record of a mutation: the sessions that a query is about are put into a table
    first (``nunchi_marked``, and ``nunchi_retained`` with their new retention), and the query names
    that table. Queries are not logged either (``log_queries = 0``). A part that a mutation replaced
    is removed ten seconds later (``old_parts_lifetime``), not eight minutes."""

    name = "clickhouse"
    _TABLES: Final = ("nunchi_sessions", "nunchi_signals")
    _PARTS: Final = "old_parts_lifetime = 10, cleanup_delay_period = 5"

    def __init__(self, url: str) -> None:
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise ConfigError("the ClickHouse URL must be http(s)://[user:password@]host:port/db")
        if parts.scheme == "http" and not _loopback(parts.hostname):
            log.warning(
                "ClickHouse is reached over plain HTTP: the values of the dataset go unencrypted"
            )
        database = parts.path.strip("/") or "default"
        if "/" in database or not database.replace("_", "").isalnum():
            raise ConfigError("the ClickHouse database name must be letters, digits and _")
        self._database = database
        netloc = parts.hostname if ":" not in parts.hostname else f"[{parts.hostname}]"
        if parts.port is not None:
            netloc += f":{parts.port}"
        self._base = urllib.parse.urlunsplit((parts.scheme, netloc, "/", "", ""))
        self._headers = {"X-ClickHouse-Database": database}
        if parts.username is not None:
            user = urllib.parse.unquote(parts.username)
            password = urllib.parse.unquote(parts.password or "")
            token = base64.b64encode(f"{user}:{password}".encode()).decode()
            self._headers["Authorization"] = f"Basic {token}"

    def _query(self, query: str, body: bytes | None = None, **params: str | int) -> str:
        arguments = {"query": query, "log_queries": "0", **{k: str(v) for k, v in params.items()}}
        request = urllib.request.Request(
            self._base + "?" + urllib.parse.urlencode(arguments),
            data=body if body is not None else b"",
            headers=self._headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=_TIMEOUT) as answer:
                return answer.read().decode("utf-8")
        except urllib.error.HTTPError as error:
            text = error.read(500).decode("utf-8", "replace").strip()
            raise OSError(f"ClickHouse answered {error.code}: {text}") from None

    def prepare(self) -> None:
        self._query(
            "CREATE TABLE IF NOT EXISTS nunchi_sessions ("
            "sid String, observed DateTime64(3, 'UTC'), day Date, os LowCardinality(String), "
            "full Bool, automation Bool, fingerprints Map(LowCardinality(String), String), "
            "rules Map(LowCardinality(String), LowCardinality(String)), "
            "expires DateTime('UTC')"
            f") ENGINE = MergeTree ORDER BY sid TTL expires DELETE SETTINGS {self._PARTS}"
        )
        self._query(
            "CREATE TABLE IF NOT EXISTS nunchi_signals ("
            "sid String, observed DateTime64(3, 'UTC'), day Date, os LowCardinality(String), "
            "signal LowCardinality(String), hash Nullable(FixedString(32)), "
            "value Nullable(String), expires DateTime('UTC')"
            f") ENGINE = MergeTree ORDER BY (signal, sid) TTL expires DELETE SETTINGS {self._PARTS}"
        )
        for table in self._TABLES:  # tables that an earlier version made
            self._query(f"ALTER TABLE {table} MODIFY SETTING {self._PARTS}")
            # It marked rows deleted that a mutation leaves on disk: they are written out.
            self._query(f"ALTER TABLE {table} APPLY DELETED MASK SETTINGS mutations_sync = 2")
        self._query("CREATE TABLE IF NOT EXISTS nunchi_marked (sid String) ENGINE = Set")
        self._query(
            "CREATE TABLE IF NOT EXISTS nunchi_retained (sid String, expires DateTime('UTC')) "
            "ENGINE = Join(ANY, LEFT, sid)"
        )

    def _mark(self, sids: Iterable[str]) -> None:
        """Puts these sessions, and no other, into ``nunchi_marked``."""
        self._query("TRUNCATE TABLE nunchi_marked")
        body = "".join(json.dumps({"sid": sid}) + "\n" for sid in sids).encode()
        self._query("INSERT INTO nunchi_marked FORMAT JSONEachRow", body)

    def _mutate(self, statement: str) -> None:
        """Runs an ``ALTER TABLE`` on both tables, and waits until its parts are written."""
        for table in self._TABLES:
            self._query(
                f"ALTER TABLE {table} {statement} "
                "SETTINGS mutations_sync = 2, allow_nondeterministic_mutations = 1"
            )

    def put(self, sessions: Mapping[str, Mapping[str, Any]]) -> None:
        if not sessions:
            return
        # What it holds of them goes first, so that a put is the same however often it is sent:
        # after one that failed half way, or one that took the place of a drop that waited. Most
        # sessions are put in for the first time, and need no mutation; the others are written out
        # by one, not by a lightweight DELETE, whose rows a later mutation would leave on disk.
        self._mark(sessions)
        db = self._database
        held = self._query(
            f"SELECT count() FROM (SELECT sid FROM nunchi_sessions WHERE sid IN {db}.nunchi_marked "
            f"UNION ALL SELECT sid FROM nunchi_signals WHERE sid IN {db}.nunchi_marked) "
            "FORMAT TabSeparatedRaw"
        )
        if held.strip() not in ("", "0"):
            self._mutate(f"DELETE WHERE sid IN {db}.nunchi_marked")
        self._query("TRUNCATE TABLE nunchi_marked")
        rows: list[str] = []
        signals: list[str] = []
        for sid, session in sessions.items():
            when = {
                "sid": sid,
                "observed": _clickhouse_time(session["observedAt"]),
                "day": _day(session["observedAt"]),
                "os": session["os"],
                "expires": _expires(session.get("retainUntil")),
            }
            fingerprints = {k: v for k, v in session["fingerprints"].items() if v is not None}
            rows.append(
                json.dumps(
                    {
                        **when,
                        "full": session["full"],
                        "automation": session["automation"],
                        "fingerprints": fingerprints,
                        "rules": session["rules"],
                    }
                )
            )
            values = session.get("values", {})
            for signal, hashed in sorted(session["signals"].items()):
                row = {**when, "signal": signal, "hash": hashed, "value": values.get(signal)}
                signals.append(json.dumps(row))
        self._query("INSERT INTO nunchi_sessions FORMAT JSONEachRow", "\n".join(rows).encode())
        if signals:
            body = "\n".join(signals).encode()
            self._query("INSERT INTO nunchi_signals FORMAT JSONEachRow", body)

    def drop(self, sids: Sequence[str]) -> None:
        if not sids:
            return
        self._mark(sids)
        # The parts that held them are written anew before this returns.
        self._mutate(f"DELETE WHERE sid IN {self._database}.nunchi_marked")
        self._query("TRUNCATE TABLE nunchi_marked")

    def retain(self, until: Mapping[str, str | None]) -> None:
        if not until:
            return
        self._mark(until)
        self._query("TRUNCATE TABLE nunchi_retained")
        body = "".join(
            json.dumps({"sid": sid, "expires": _expires(at)}) + "\n" for sid, at in until.items()
        ).encode()
        self._query("INSERT INTO nunchi_retained FORMAT JSONEachRow", body)
        db = self._database
        self._mutate(
            f"UPDATE expires = joinGet('{db}.nunchi_retained', 'expires', sid) "
            f"WHERE sid IN {db}.nunchi_marked"
        )
        self._query("TRUNCATE TABLE nunchi_marked")
        self._query("TRUNCATE TABLE nunchi_retained")

    def clear(self) -> None:
        for table in (*self._TABLES, "nunchi_marked", "nunchi_retained"):
            self._query(f"TRUNCATE TABLE IF EXISTS {table}")

    def sids(self) -> set[str]:
        text = self._query(
            "SELECT DISTINCT sid FROM (SELECT sid FROM nunchi_sessions "
            "UNION ALL SELECT sid FROM nunchi_signals) FORMAT TabSeparatedRaw"
        )
        return {line for line in text.splitlines() if line}

    def settle(self) -> None:
        pass

    def close(self) -> None:
        pass


class Postgres:
    """PostgreSQL by a libpq URL: ``postgresql://user:password@host:5432/database?sslmode=...``.

    A ``DELETE`` leaves the rows in the table files until their room is used again, and ``VACUUM``
    does not overwrite them either. So the tables are written anew after deletions
    (``VACUUM FULL``), which locks them while it runs: some 0.7 seconds for 100 000 sessions. That
    happens at once after a deletion when the last one was ``_COMPACT`` seconds ago or more, else
    when they have passed, or when the worker starts again; a query of the operator's that holds a
    table longer than ``_LOCK_WAIT`` puts it off by ``_RETRY`` seconds."""

    name = "postgres"
    _TABLES: Final = ("nunchi_anomaly", "nunchi_visitor", "nunchi_session")
    _COMPACT: Final = 60.0
    _LOCK_WAIT: Final = "5s"
    _RETRY: Final = 30.0

    def __init__(self, url: str) -> None:
        try:
            import psycopg  # an optional dependency: only when PostgreSQL is named
        except ImportError:
            raise ConfigError(
                "PostgreSQL needs psycopg: install nunchi-analysis[postgres]"
            ) from None
        parts = urllib.parse.urlsplit(url)
        if parts.scheme not in ("postgres", "postgresql"):
            raise ConfigError("the PostgreSQL URL must be postgresql://...")
        query = urllib.parse.parse_qs(parts.query)
        host = parts.hostname or ""
        if not _loopback(host) and not host.startswith("/") and "sslmode" not in query:
            log.warning("PostgreSQL is reached without sslmode in its URL: libpq may not encrypt")
        self._psycopg = psycopg
        self._url = url
        self._db: Any = None
        self._pending = True  # a deletion before a restart may not have been compacted
        self._compacted = float("-inf")
        self._retry_at = float("-inf")

    def _connection(self) -> Any:
        if self._db is None or self._db.closed:
            self._db = self._psycopg.connect(self._url, autocommit=True, connect_timeout=10)
        return self._db

    def _run(self, work: Callable[[Any], Any]) -> Any:
        db = self._connection()
        try:
            return work(db)
        except self._psycopg.OperationalError:
            db.close()
            raise

    def prepare(self) -> None:
        def create(db: Any) -> None:
            with db.transaction():
                db.execute(
                    "CREATE TABLE IF NOT EXISTS nunchi_session ("
                    "sid text PRIMARY KEY, manifest text NOT NULL, observed timestamptz NOT NULL, "
                    "os text NOT NULL, full_browser boolean NOT NULL, automation boolean NOT NULL, "
                    "fingerprints jsonb NOT NULL, rules jsonb NOT NULL, retain_until timestamptz)"
                )
                db.execute(
                    "CREATE TABLE IF NOT EXISTS nunchi_visitor ("
                    "visitor text NOT NULL, "
                    "sid text NOT NULL REFERENCES nunchi_session ON DELETE CASCADE, "
                    "PRIMARY KEY (visitor, sid))"
                )
                db.execute("CREATE INDEX IF NOT EXISTS nunchi_visitor_sid ON nunchi_visitor (sid)")
                db.execute(
                    "CREATE TABLE IF NOT EXISTS nunchi_anomaly ("
                    "sid text NOT NULL REFERENCES nunchi_session ON DELETE CASCADE, "
                    "kind text NOT NULL, rule_id text NOT NULL, severity text NOT NULL, "
                    "finding text NOT NULL, summary text NOT NULL, observed timestamptz NOT NULL, "
                    "os text NOT NULL, browser text NOT NULL, params jsonb NOT NULL, "
                    "signals jsonb NOT NULL)"
                )
                db.execute("CREATE INDEX IF NOT EXISTS nunchi_anomaly_sid ON nunchi_anomaly (sid)")

        self._run(create)

    def put(self, sessions: Mapping[str, Mapping[str, Any]]) -> None:
        if not sessions:
            return
        jsonb = self._psycopg.types.json.Jsonb

        def write(db: Any) -> None:
            with db.transaction(), db.cursor() as cursor:
                cursor.execute("DELETE FROM nunchi_session WHERE sid = ANY(%s)", (list(sessions),))
                cursor.executemany(
                    "INSERT INTO nunchi_session VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                    [
                        (
                            sid,
                            s["manifest"],
                            parse_time(s["observedAt"]),
                            s["os"],
                            s["full"],
                            s["automation"],
                            jsonb(s["fingerprints"]),
                            jsonb(s["rules"]),
                            parse_time(s["retainUntil"]) if s.get("retainUntil") else None,
                        )
                        for sid, s in sessions.items()
                    ],
                )
                visitors = [
                    (visitor, sid)
                    for sid, s in sessions.items()
                    for visitor in dict.fromkeys(s["visitors"])
                ]
                if visitors:
                    cursor.executemany("INSERT INTO nunchi_visitor VALUES (%s, %s)", visitors)
                anomalies = [
                    (
                        sid,
                        item["kind"],
                        item["ruleId"],
                        item["severity"],
                        item["finding"],
                        item["summary"],
                        parse_time(item["observedAt"]),
                        item["os"],
                        item["browser"],
                        jsonb(item["params"]),
                        jsonb(item["signals"]),
                    )
                    for sid, s in sessions.items()
                    for item in s.get("anomalies", ())
                ]
                if anomalies:
                    cursor.executemany(
                        "INSERT INTO nunchi_anomaly "
                        "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
                        anomalies,
                    )

        self._run(write)

    def drop(self, sids: Sequence[str]) -> None:
        if not sids:
            return

        def delete(db: Any) -> None:
            with db.transaction():
                db.execute("DELETE FROM nunchi_session WHERE sid = ANY(%s)", (list(sids),))

        self._run(delete)
        self._pending = True
        self.settle()

    def settle(self) -> None:
        now = time.monotonic()
        if not self._pending or now - self._compacted < self._COMPACT or now < self._retry_at:
            return

        def compact(db: Any) -> None:
            db.execute(f"SET lock_timeout = '{self._LOCK_WAIT}'")
            try:
                for table in self._TABLES:
                    db.execute(f"VACUUM FULL {table}")
            finally:
                db.execute("RESET lock_timeout")

        try:
            self._run(compact)
        except self._psycopg.errors.LockNotAvailable:
            # Somebody's query holds a table: the rows are deleted, their files are written anew
            # a little later.
            log.warning(
                "PostgreSQL's tables are in use: they are written anew in %.0f seconds",
                self._RETRY,
            )
            self._retry_at = time.monotonic() + self._RETRY
            return
        self._pending, self._compacted = False, time.monotonic()

    def retain(self, until: Mapping[str, str | None]) -> None:
        def update(db: Any) -> None:
            with db.transaction(), db.cursor() as cursor:
                cursor.executemany(
                    "UPDATE nunchi_session SET retain_until = %s WHERE sid = %s",
                    [(parse_time(at) if at else None, sid) for sid, at in until.items()],
                )

        self._run(update)

    def clear(self) -> None:
        def truncate(db: Any) -> None:
            names = ", ".join(self._TABLES)
            db.execute(f"TRUNCATE {names}")

        self._run(truncate)

    def sids(self) -> set[str]:
        return self._run(
            lambda db: {row[0] for row in db.execute("SELECT sid FROM nunchi_session")}
        )

    def close(self) -> None:
        if self._db is not None:
            self._db.close()


def open_store(name: str, url: str) -> Store:
    """The database ``name`` (``clickhouse`` or ``postgres``) at ``url``."""
    if name == "clickhouse":
        return ClickHouse(url)
    if name == "postgres":
        return Postgres(url)
    raise ConfigError(f"no database {name!r}")


class Mirror:
    """Sends one database its outbox, and takes out of it what the index does not hold."""

    def __init__(self, dataset: Dataset, store: Store, stop: threading.Event) -> None:
        self._dataset = dataset
        self._store = store
        self._stop = stop
        self._prepared = False
        self._failures = 0
        self._failed_at = float("-inf")
        self._reconciled: tuple[int, float] | None = None  # of which generation, and when

    def run(self) -> None:
        """Works until ``stop`` is set."""
        while not self._stop.is_set():
            try:
                busy = self.step()
            except Exception as error:  # the database is away, or refuses: later again
                self._failed(error)
                continue
            if self._failures:
                log.info("%s takes the dataset again", self._store.name)
                self._failures = 0
            if not busy:
                self._stop.wait(_PAUSE)

    def _failed(self, error: Exception) -> None:
        self._failures += 1
        now = time.monotonic()
        if now - self._failed_at >= 300 or self._failures == 1:
            self._failed_at = now
            log.error("%s cannot be written: %s", self._store.name, error)
        self._stop.wait(min(2.0**self._failures, _BACKOFF_MAX))

    def step(self) -> bool:
        """Sends what waits, or compares the database with the index. Returns whether there was
        something to send."""
        if not self._prepared:
            self._store.prepare()
            self._prepared = True
        messages = self._dataset.outbox(self._store.name, _BATCH)
        for run in _runs(messages):
            self._send(run)
            self._dataset.told(self._store.name, run)
        self._store.settle()  # also while sessions keep coming
        if messages:
            return True
        self._reconcile()
        return False

    def _send(self, run: Sequence[Message]) -> None:
        op = run[0].op
        if op == "clear":
            self._store.clear()
            self._reconciled = None
        elif op == "drop":
            self._store.drop([m.sid for m in run])
        elif op == "put":
            self._store.put({m.sid: m.payload or {} for m in run})
        elif op == "retain":
            self._store.retain({m.sid: (m.payload or {}).get("retainUntil") for m in run})
        else:
            raise ValueError(f"an outbox message of the kind {op!r}")

    def _reconcile(self) -> None:
        """Takes out what the database holds of sessions that the index does not, once the index
        holds all that the feed said, and then now and then."""
        if not self._dataset.ready.is_set():
            return
        now, generation = time.monotonic(), self._dataset.generation
        kept = self._reconciled
        if kept is not None and kept[0] == generation and now - kept[1] < _RECONCILE:
            return
        held = self._store.sids()  # before the index: a session put in since is not among them
        if self._dataset.outbox(self._store.name, 1):
            return  # it is told something first
        extra = sorted(held - self._dataset.mirrored())
        if extra:
            log.info(
                "%s held %d sessions that the index does not: dropped", self._store.name, len(extra)
            )
            for start in range(0, len(extra), _BATCH):
                self._store.drop(extra[start : start + _BATCH])
        self._reconciled = (generation, now)


def _runs(messages: Sequence[Message]) -> list[list[Message]]:
    """The messages in runs of one kind, in order; a ``clear`` is a run of its own."""
    runs: list[list[Message]] = []
    for message in messages:
        if runs and runs[-1][0].op == message.op and message.op != "clear":
            runs[-1].append(message)
        else:
            runs.append([message])
    return runs
