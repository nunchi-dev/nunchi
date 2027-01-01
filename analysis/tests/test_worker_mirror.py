"""The copies of the dataset index in ClickHouse and PostgreSQL: what they are told, and when.

The tests of the databases themselves run where ``NUNCHI_TEST_CLICKHOUSE_URL`` and
``NUNCHI_TEST_POSTGRES_URL`` name ones that may be emptied (CI starts both).
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.parse
import urllib.request
from collections.abc import Iterator, Mapping, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from worker_support import record

from nunchi_analysis.layers import signal_hash
from nunchi_analysis.versioning import get_suite
from nunchi_analysis.worker import dataset as dataset_module
from nunchi_analysis.worker.client import ConfigError, FeedItem
from nunchi_analysis.worker.dataset import Dataset, Message
from nunchi_analysis.worker.mirror import ClickHouse, Mirror, Postgres, open_store
from nunchi_analysis.worker.result import RECORDED_SIGNALS
from nunchi_analysis.worker.sandbox import Terms

NOW = datetime.now(UTC)
VISITOR = "v_" + "c" * 32
SIGNAL = RECORDED_SIGNALS[0]
VALUE = json.dumps({"languages": ["ko-KR", "en"]}, separators=(",", ":"))
ANOMALY = {
    "browser": "Chrome 140",
    "finding": "f",
    "kind": "bot",
    "observedAt": "2026-12-10T09:00:00.000Z",
    "os": "windows",
    "params": {"x": 1},
    "ruleId": "ua-vs-platform",
    "sessionId": "s_1",
    "severity": "low",
    "signals": [SIGNAL],
    "summary": "s",
}


def item(sid: str, kind: str = "sealed", manifest: str | None = "m1", contributes: bool = True):
    return FeedItem(sid=sid, type=kind, manifest=manifest, contributes=contributes)


def measured(dataset: Dataset, sid: str, **fields: Any) -> None:
    dataset.apply([item(sid)], f"cursor of {sid}")
    what = record(sid, observed_at=NOW.isoformat(), stored_ids=(VISITOR,), **fields)
    dataset.measured(
        sid,
        ["m1"],
        "i1",
        what,
        values={SIGNAL: VALUE},
        anomalies=[{**ANOMALY, "sessionId": sid}, {**ANOMALY, "sessionId": "s_other"}],
    )


def told(dataset: Dataset, store: str = "clickhouse") -> list[tuple[str, str]]:
    return [(m.sid, m.op) for m in dataset.outbox(store, 1000)]


@pytest.fixture
def dataset() -> Iterator[Dataset]:
    one = Dataset(mirrors=["clickhouse", "postgres"])
    one.caught_up()
    one.told("clickhouse", one.outbox("clickhouse"))  # the clear of a new index
    one.told("postgres", one.outbox("postgres"))
    yield one
    one.close()


# ── The outbox ──────────────────────────────────────────────────────────────────────────────────


def test_a_new_index_clears_the_databases() -> None:
    one = Dataset(mirrors=["clickhouse"])
    assert told(one) == [("", "clear")]
    assert told(one, "postgres") == []  # not named
    one.close()


def test_without_databases_nothing_waits() -> None:
    one = Dataset()
    measured(one, "s_1")
    assert one.outbox("clickhouse") == []
    one.close()


def test_a_measured_session_is_put_in_every_database(dataset: Dataset) -> None:
    measured(dataset, "s_1")
    for store in ("clickhouse", "postgres"):
        (message,) = dataset.outbox(store)
        assert (message.sid, message.op) == ("s_1", "put")
        payload = message.payload or {}
        assert payload.get("values") == ({SIGNAL: VALUE} if store == "clickhouse" else None)
        assert payload["manifest"] == "m1" and payload["os"] == "windows"
        assert payload["signals"] == dict(record("s_1").signals)
        assert [a["sessionId"] for a in payload["anomalies"]] == ["s_1"]  # nobody else's
        assert payload["visitors"] == [dataset._blinded(VISITOR)]
        assert VISITOR not in json.dumps(payload)  # the first-party id itself is not given


def test_a_value_of_a_signal_that_the_record_lacks_is_not_given(dataset: Dataset) -> None:
    dataset.apply([item("s_1")], "c")
    other = RECORDED_SIGNALS[-1]
    assert other not in record("s_1").signals
    dataset.measured("s_1", ["m1"], "i1", record("s_1"), values={other: VALUE})
    assert (dataset.outbox("clickhouse")[0].payload or {})["values"] == {}


def test_a_withdrawal_takes_the_place_of_a_put_that_waits(dataset: Dataset) -> None:
    measured(dataset, "s_1")
    measured(dataset, "s_2")
    dataset.apply([item("s_1", contributes=False)], "c2")
    assert told(dataset) == [("s_2", "put"), ("s_1", "drop")]


def test_a_put_again_takes_the_place_of_the_first(dataset: Dataset) -> None:
    measured(dataset, "s_1")
    dataset.apply([item("s_1", manifest="m2")], "c2")
    dataset.measured("s_1", ["m2"], "i2", record("s_1", observed_at=NOW.isoformat()))
    assert told(dataset) == [("s_1", "put")]
    payload = dataset.outbox("clickhouse")[0].payload or {}
    assert payload["manifest"] == "m2"


def test_a_deletion_is_told_after_a_put_that_is_being_sent(dataset: Dataset) -> None:
    measured(dataset, "s_1")
    sending = dataset.outbox("clickhouse")
    dataset.forget("s_1")
    dataset.told("clickhouse", sending)  # the put went: the drop still waits
    assert told(dataset) == [("s_1", "drop")]


def test_a_session_that_is_no_part_of_the_dataset_is_dropped(dataset: Dataset) -> None:
    measured(dataset, "s_1")
    dataset.apply([item("s_1", manifest="m2")], "c2")
    dataset.measured("s_1", ["m2"], "i2", record("s_1", origin="lab"))
    assert told(dataset) == [("s_1", "drop")]


def test_another_retention_is_told(dataset: Dataset) -> None:
    measured(dataset, "s_1")
    dataset.told("clickhouse", dataset.outbox("clickhouse"))
    later = (NOW + timedelta(days=20)).isoformat()
    dataset.apply([item("s_1", manifest="m2")], "c2")
    dataset.renewed("s_1", "m2", "i1", Terms(later, "visitor"))
    (message,) = dataset.outbox("clickhouse")
    assert (message.op, message.payload) == ("retain", {"retainUntil": later})
    dataset.renewed("s_1", "m2", "i1", Terms(later, "visitor"))  # the same: nothing new
    assert len(dataset.outbox("clickhouse")) == 1


def test_expired_sessions_are_dropped(dataset: Dataset) -> None:
    gone = (NOW - timedelta(hours=1)).isoformat()
    measured(dataset, "s_1", retain_until=gone)
    dataset.expire()
    assert told(dataset) == [("s_1", "drop")]


def test_a_reset_clears_everything_that_waits(dataset: Dataset) -> None:
    measured(dataset, "s_1")
    dataset.reset()
    assert told(dataset) == [("", "clear")]


def test_the_outbox_outlasts_a_restart(tmp_path: Path) -> None:
    one = Dataset(tmp_path, mirrors=["clickhouse", "postgres"])
    one.told("clickhouse", one.outbox("clickhouse"))
    measured(one, "s_1")
    one.close()
    again = Dataset(tmp_path, mirrors=["clickhouse"])  # postgres is no longer named
    assert told(again) == [("s_1", "put")]
    assert told(again, "postgres") == []
    again.close()
    third = Dataset(tmp_path, mirrors=["clickhouse", "postgres"])
    assert told(third, "postgres") == []  # it was forgotten, and the reconciliation sees to it
    third.close()


def test_a_full_outbox_takes_no_more_puts_but_every_drop(
    dataset: Dataset, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr(dataset_module, "MAX_OUTBOX", 2)
    for sid in ("s_1", "s_2", "s_3"):
        measured(dataset, sid)
    assert [sid for sid, _ in told(dataset)] == ["s_1", "s_2"]
    assert "takes nothing" in caplog.text
    dataset.forget("s_3")
    dataset.forget("s_1")
    assert told(dataset) == [("s_2", "put"), ("s_3", "drop"), ("s_1", "drop")]


# ── Sending ─────────────────────────────────────────────────────────────────────────────────────


class FakeStore:
    name = "clickhouse"

    def __init__(self) -> None:
        self.held: dict[str, Mapping[str, Any]] = {}
        self.calls: list[tuple[str, Any]] = []
        self.fail = False
        self.prepared = 0
        self.settled = 0

    def _call(self, name: str, what: Any) -> None:
        if self.fail:
            raise OSError("away")
        self.calls.append((name, what))

    def prepare(self) -> None:
        self._call("prepare", None)
        self.prepared += 1

    def put(self, sessions: Mapping[str, Mapping[str, Any]]) -> None:
        self._call("put", sorted(sessions))
        self.held.update(sessions)

    def drop(self, sids: Sequence[str]) -> None:
        self._call("drop", list(sids))
        for sid in sids:
            self.held.pop(sid, None)

    def retain(self, until: Mapping[str, str | None]) -> None:
        self._call("retain", dict(until))

    def clear(self) -> None:
        self._call("clear", None)
        self.held.clear()

    def sids(self) -> set[str]:
        self._call("sids", None)
        return set(self.held)

    def settle(self) -> None:
        self.settled += 1

    def close(self) -> None:
        pass


def test_the_outbox_is_sent_in_order(dataset: Dataset) -> None:
    store = FakeStore()
    mirror = Mirror(dataset, store, threading.Event())
    measured(dataset, "s_1")
    measured(dataset, "s_2")
    dataset.forget("s_1")
    assert mirror.step() is True
    assert store.calls == [("prepare", None), ("put", ["s_2"]), ("drop", ["s_1"])]
    assert store.settled == 1  # what is left of the deletion, while more may come
    assert dataset.outbox("clickhouse") == [] and set(store.held) == {"s_2"}


def test_what_a_database_did_not_take_waits(dataset: Dataset) -> None:
    store = FakeStore()
    mirror = Mirror(dataset, store, threading.Event())
    measured(dataset, "s_1")
    store.fail = True
    with pytest.raises(OSError):
        mirror.step()
    assert told(dataset) == [("s_1", "put")]
    store.fail = False
    mirror.step()
    assert told(dataset) == [] and set(store.held) == {"s_1"}


def test_what_the_index_does_not_hold_is_taken_out(dataset: Dataset) -> None:
    store = FakeStore()
    store.held = {"s_old": {}, "s_1": {}}
    mirror = Mirror(dataset, store, threading.Event())
    measured(dataset, "s_1")
    mirror.step()  # the put
    assert mirror.step() is False  # nothing waits: it compares
    assert set(store.held) == {"s_1"}
    store.held["s_older"] = {}
    mirror.step()
    assert "s_older" in store.held  # not again before an hour, or a new index
    dataset.reset()
    mirror.step()  # the clear
    mirror.step()
    assert store.held == {}


def test_nothing_is_taken_out_before_the_index_is_whole() -> None:
    one = Dataset(mirrors=["clickhouse"])
    store = FakeStore()
    mirror = Mirror(one, store, threading.Event())
    mirror.step()  # the clear
    store.held = {"s_1": {}}
    mirror.step()
    assert store.held == {"s_1": {}}
    one.close()


def test_a_database_that_comes_back_is_written(dataset: Dataset) -> None:
    store = FakeStore()
    stop = threading.Event()
    mirror = Mirror(dataset, store, stop)
    store.fail = True
    measured(dataset, "s_1")
    thread = threading.Thread(target=mirror.run)
    thread.start()
    try:
        store.fail = False
        deadline = datetime.now(UTC) + timedelta(seconds=10)
        while "s_1" not in store.held and datetime.now(UTC) < deadline:
            stop.wait(0.05)
    finally:
        stop.set()
        thread.join(5)
    assert "s_1" in store.held


def test_the_stores_are_named() -> None:
    with pytest.raises(ConfigError):
        open_store("mysql", "mysql://x")
    with pytest.raises(ConfigError):
        ClickHouse("ftp://host/db")
    with pytest.raises(ConfigError):
        ClickHouse("http://127.0.0.1:8123/no;way")
    with pytest.raises(ConfigError):
        Postgres("mysql://host/db")


# ── The values ──────────────────────────────────────────────────────────────────────────────────


def test_a_value_is_what_its_digest_is_of(tmp_path: Path) -> None:
    from test_worker_result import analysed

    analysis = analysed(tmp_path, stored_id=VISITOR)
    suite = get_suite(analysis.suite)
    assert analysis.values and set(analysis.values) <= set(analysis.record.signals)
    fingerprints = json.loads(analysis.parts["derived/fingerprints.json"])["signals"]
    for signal_id, text in analysis.values.items():
        entry = next(e for e in fingerprints[signal_id].values() if e.get("hash") is not None)
        assert (
            signal_hash(suite.signal_hash, signal_id, entry["v"], entry["norm"], json.loads(text))
            == analysis.record.signals[signal_id]
        )
    for signal_id, hashed in analysis.record.signals.items():
        assert (hashed is None) == (signal_id not in analysis.values)


def test_a_large_value_is_given_by_its_digest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from test_worker_result import analysed

    from nunchi_analysis.worker import result

    monkeypatch.setattr(result, "MAX_VALUE_BYTES", 8)
    analysis = analysed(tmp_path)
    for text in analysis.values.values():
        value = json.loads(text)
        assert set(value) == {"$digest", "bytes"} and value["bytes"] > 8


# ── The databases ───────────────────────────────────────────────────────────────────────────────

CLICKHOUSE = os.environ.get("NUNCHI_TEST_CLICKHOUSE_URL")
POSTGRES = os.environ.get("NUNCHI_TEST_POSTGRES_URL")


def session(sid: str, **fields: Any) -> dict[str, Any]:
    return {
        "manifest": "m1",
        "observedAt": "2026-12-10T09:00:00.123Z",
        "os": "windows",
        "full": True,
        "automation": False,
        "visitors": ["b" * 32],
        "fingerprints": {"browserFP": "a" * 32, "networkFP": None},
        "signals": {SIGNAL: "d" * 32, RECORDED_SIGNALS[1]: None},
        "values": {SIGNAL: VALUE},
        "rules": {"ua-vs-platform": "pass"},
        "anomalies": [{**ANOMALY, "sessionId": sid}],
        "retainUntil": "2027-01-09T09:00:00.000Z",
        **fields,
    }


def clickhouse_rows(url: str, query: str) -> list[dict[str, Any]]:
    parts = urllib.parse.urlsplit(url)
    base = f"{parts.scheme}://{parts.hostname}:{parts.port}/"
    request = urllib.request.Request(
        base + "?" + urllib.parse.urlencode({"query": query + " FORMAT JSONEachRow"}),
        headers={
            "X-ClickHouse-User": urllib.parse.unquote(parts.username or "default"),
            "X-ClickHouse-Key": urllib.parse.unquote(parts.password or ""),
            "X-ClickHouse-Database": parts.path.strip("/") or "default",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as answer:
        return [json.loads(line) for line in answer.read().decode().splitlines() if line]


@pytest.fixture
def clickhouse() -> Iterator[ClickHouse]:
    if not CLICKHOUSE:
        pytest.skip("NUNCHI_TEST_CLICKHOUSE_URL names no ClickHouse")
    store = ClickHouse(CLICKHOUSE)
    store.prepare()
    store.clear()
    yield store
    store.clear()


@pytest.mark.skipif(not CLICKHOUSE, reason="NUNCHI_TEST_CLICKHOUSE_URL names no ClickHouse")
def test_clickhouse_holds_the_sessions_and_their_values(clickhouse: ClickHouse) -> None:
    assert CLICKHOUSE is not None
    clickhouse.prepare()  # again: nothing changes
    clickhouse.put({"s_1": session("s_1"), "s_2": session("s_2", os="mac")})
    assert clickhouse.sids() == {"s_1", "s_2"}
    rows = clickhouse_rows(
        CLICKHOUSE, "SELECT * FROM nunchi_signals WHERE sid = 's_1' ORDER BY signal"
    )
    by_signal = {row["signal"]: row for row in rows}
    assert by_signal[SIGNAL]["value"] == VALUE and by_signal[SIGNAL]["hash"] == "d" * 32
    assert by_signal[RECORDED_SIGNALS[1]]["hash"] is None
    assert by_signal[SIGNAL]["day"] == "2026-12-10"
    (row,) = clickhouse_rows(CLICKHOUSE, "SELECT * FROM nunchi_sessions WHERE sid = 's_2'")
    assert row["os"] == "mac" and row["fingerprints"] == {"browserFP": "a" * 32}
    assert row["expires"] == "2027-01-10 09:00:00"
    # Put in again with one signal fewer: the other goes.
    clickhouse.put({"s_1": session("s_1", signals={SIGNAL: "e" * 32}, values={})})
    rows = clickhouse_rows(
        CLICKHOUSE, "SELECT signal, hash, value FROM nunchi_signals WHERE sid = 's_1'"
    )
    assert rows == [{"signal": SIGNAL, "hash": "e" * 32, "value": None}]
    clickhouse.retain({"s_1": None, "s_2": "2027-02-01T00:00:00Z", "s_gone": None})
    rows = clickhouse_rows(CLICKHOUSE, "SELECT sid, expires FROM nunchi_sessions ORDER BY sid")
    assert rows == [
        {"sid": "s_1", "expires": "2106-01-01 00:00:00"},
        {"sid": "s_2", "expires": "2027-02-02 00:00:00"},
    ]
    rows = clickhouse_rows(
        CLICKHOUSE, "SELECT DISTINCT expires FROM nunchi_signals WHERE sid = 's_2'"
    )
    assert rows == [{"expires": "2027-02-02 00:00:00"}]


def clickhouse_counts(sid: str) -> tuple[int, int]:
    assert CLICKHOUSE is not None
    counts = []
    for table in ("nunchi_sessions", "nunchi_signals"):
        (row,) = clickhouse_rows(
            CLICKHOUSE,
            f"SELECT count() AS n FROM {table} WHERE sid = '{sid}' SETTINGS apply_deleted_mask = 0",
        )
        counts.append(int(row["n"]))
    return counts[0], counts[1]


@pytest.mark.skipif(not CLICKHOUSE, reason="NUNCHI_TEST_CLICKHOUSE_URL names no ClickHouse")
def test_a_put_that_is_sent_again_puts_in_one_session(
    clickhouse: ClickHouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After one that failed half way, the sessions in and the signals not."""
    query = clickhouse._query

    def broken(text: str, body: bytes | None = None, **params: str | int) -> str:
        if text.startswith("INSERT INTO nunchi_signals"):
            raise OSError("the connection broke off")
        return query(text, body, **params)

    monkeypatch.setattr(clickhouse, "_query", broken)
    with pytest.raises(OSError):
        clickhouse.put({"s_1": session("s_1")})
    assert clickhouse_counts("s_1") == (1, 0)
    monkeypatch.setattr(clickhouse, "_query", query)
    clickhouse.put({"s_1": session("s_1")})
    clickhouse.put({"s_1": session("s_1")})
    assert clickhouse_counts("s_1") == (1, 2)


@pytest.mark.skipif(not CLICKHOUSE, reason="NUNCHI_TEST_CLICKHOUSE_URL names no ClickHouse")
def test_a_session_that_comes_back_before_its_drop_is_there_once(
    clickhouse: ClickHouse,
) -> None:
    """Withdrawn, and contributed again before ClickHouse was told: the put takes the place of
    the drop, while ClickHouse still holds the session."""
    one = Dataset(mirrors=["clickhouse"])
    one.caught_up()
    mirror = Mirror(one, clickhouse, threading.Event())
    measured(one, "s_1")
    while mirror.step():
        pass
    assert clickhouse_counts("s_1") == (1, 3)
    one.apply([item("s_1", contributes=False)], "c2")
    measured(one, "s_1")  # before the drop went
    assert told(one) == [("s_1", "put")]
    while mirror.step():
        pass
    assert clickhouse_counts("s_1") == (1, 3)
    one.close()


@pytest.mark.skipif(not CLICKHOUSE, reason="NUNCHI_TEST_CLICKHOUSE_URL names no ClickHouse")
def test_clickhouse_forgets_for_good(clickhouse: ClickHouse) -> None:
    assert CLICKHOUSE is not None
    clickhouse.put({"s_1": session("s_1"), "s_2": session("s_2"), "it's": session("it's")})
    clickhouse.drop(["s_1", "it's"])
    assert clickhouse.sids() == {"s_2"}
    # The parts were rewritten: no part that is still active holds the rows.
    left = clickhouse_rows(
        CLICKHOUSE,
        "SELECT count() AS n FROM nunchi_signals WHERE sid IN ('s_1', 'it''s') "
        "SETTINGS apply_deleted_mask = 0",
    )
    assert left == [{"n": "0"}] or left == [{"n": 0}]
    # No query names the sessions: neither the query log nor the mutations hold their ids.
    clickhouse._query("SYSTEM FLUSH LOGS")
    logged = clickhouse_rows(
        CLICKHOUSE,
        "SELECT count() AS n FROM system.query_log WHERE event_time >= now() - 60 "
        "AND (query LIKE 'ALTER TABLE nunchi\\_%' OR query LIKE 'DELETE FROM nunchi\\_%')",
    )
    assert logged in ([{"n": 0}], [{"n": "0"}])
    commands = clickhouse_rows(
        CLICKHOUSE,
        "SELECT command FROM system.mutations WHERE table LIKE 'nunchi\\_%' "
        "AND database = currentDatabase()",
    )
    assert commands and not [c for c in commands if "s_1" in c["command"]]
    # The parts that held them go within seconds.
    deadline = time.monotonic() + 40
    while True:
        old = clickhouse_rows(
            CLICKHOUSE,
            "SELECT count() AS n FROM system.parts WHERE database = currentDatabase() "
            "AND table LIKE 'nunchi\\_s%' AND NOT active",
        )
        if old in ([{"n": 0}], [{"n": "0"}]) or time.monotonic() > deadline:
            break
        time.sleep(1)
    assert old in ([{"n": 0}], [{"n": "0"}])
    clickhouse.clear()
    assert clickhouse.sids() == set()


@pytest.fixture
def postgres() -> Iterator[Postgres]:
    if not POSTGRES:
        pytest.skip("NUNCHI_TEST_POSTGRES_URL names no PostgreSQL")
    store = Postgres(POSTGRES)
    store.prepare()
    store.clear()
    yield store
    store.clear()
    store.close()


@pytest.mark.skipif(not POSTGRES, reason="NUNCHI_TEST_POSTGRES_URL names no PostgreSQL")
def test_postgres_holds_sessions_visitors_and_anomalies(postgres: Postgres) -> None:
    import psycopg

    assert POSTGRES is not None
    postgres.prepare()
    postgres.put({"s_1": session("s_1"), "s_2": session("s_2", visitors=[])})
    postgres.put({"s_1": session("s_1", anomalies=[])})  # in place of the first
    assert postgres.sids() == {"s_1", "s_2"}
    postgres.retain({"s_2": None})
    with psycopg.connect(POSTGRES) as db:
        (count,) = db.execute("SELECT count(*) FROM nunchi_anomaly").fetchone() or (None,)
        assert count == 1  # of s_2
        visitors = db.execute("SELECT visitor, sid FROM nunchi_visitor").fetchall()
        assert visitors == [("b" * 32, "s_1")]
        row = db.execute(
            "SELECT manifest, os, full_browser, fingerprints, retain_until "
            "FROM nunchi_session WHERE sid = 's_2'"
        ).fetchone()
        assert row is not None and row[:3] == ("m1", "windows", True) and row[4] is None
        assert row[3] == {"browserFP": "a" * 32, "networkFP": None}
        columns = {
            r[0]
            for r in db.execute(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name LIKE 'nunchi_%'"
            )
        }
        assert "value" not in columns  # no signal value goes to PostgreSQL
    files = "SELECT relfilenode FROM pg_class WHERE relname = 'nunchi_session'"
    with psycopg.connect(POSTGRES) as db:
        (before,) = db.execute(files).fetchone() or (None,)
    postgres.drop(["s_1"])
    assert postgres.sids() == {"s_2"}
    with psycopg.connect(POSTGRES) as db:
        assert db.execute("SELECT count(*) FROM nunchi_visitor").fetchone() == (0,)
        (after,) = db.execute(files).fetchone() or (None,)
    assert after != before  # written anew: the deleted rows are not in the new file
    postgres.drop(["s_2"])  # within the minute: later
    with psycopg.connect(POSTGRES) as db:
        assert db.execute(files).fetchone() == (after,)
    postgres.settle()
    with psycopg.connect(POSTGRES) as db:
        assert db.execute(files).fetchone() == (after,)
    postgres._compacted -= 60
    postgres.settle()
    with psycopg.connect(POSTGRES) as db:
        assert db.execute(files).fetchone() != (after,)


@pytest.mark.skipif(not POSTGRES, reason="NUNCHI_TEST_POSTGRES_URL names no PostgreSQL")
def test_a_table_in_use_puts_the_compaction_off(
    postgres: Postgres, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import psycopg

    assert POSTGRES is not None
    monkeypatch.setattr(Postgres, "_LOCK_WAIT", "200ms")
    postgres.put({"s_1": session("s_1")})
    with psycopg.connect(POSTGRES) as other:
        other.execute("SELECT count(*) FROM nunchi_session")  # holds it until the end
        postgres.drop(["s_1"])  # deleted; written anew later
        assert postgres.sids() == set()
    assert postgres._pending and "in use" in caplog.text
    assert not [r for r in caplog.records if r.levelname == "ERROR"]
    postgres.settle()  # not before the retry is due
    assert postgres._pending
    postgres._retry_at = 0.0
    postgres.settle()
    assert not postgres._pending


@pytest.mark.skipif(
    not (CLICKHOUSE and POSTGRES), reason="the databases are named by NUNCHI_TEST_*_URL"
)
def test_the_index_and_the_databases_go_together(
    clickhouse: ClickHouse, postgres: Postgres
) -> None:
    one = Dataset(mirrors=["clickhouse", "postgres"])
    one.caught_up()
    stop = threading.Event()
    mirrors = [Mirror(one, store, stop) for store in (clickhouse, postgres)]
    measured(one, "s_1")
    measured(one, "s_2")
    for mirror in mirrors:
        while mirror.step():
            pass
    assert clickhouse.sids() == postgres.sids() == {"s_1", "s_2"}
    one.apply([item("s_1", "deleted", manifest=None, contributes=False)], "c2")
    for mirror in mirrors:
        while mirror.step():
            pass
    assert clickhouse.sids() == postgres.sids() == {"s_2"}
    one.close()


def test_messages_are_plain(dataset: Dataset) -> None:
    measured(dataset, "s_1")
    (message,) = dataset.outbox("postgres")
    assert isinstance(message, Message) and json.loads(json.dumps(message.payload))


def test_the_image_installs_the_locked_psycopg() -> None:
    """docker/postgres.txt pins what uv.lock pins, by hashes that uv.lock has."""
    import tomllib

    root = Path(__file__).resolve().parents[1]
    locked = tomllib.loads((root / "uv.lock").read_text(encoding="utf-8"))
    known = {
        package["name"]: (
            package["version"],
            {wheel["hash"] for wheel in package.get("wheels", ())},
        )
        for package in locked["package"]
    }
    text = (root / "docker" / "postgres.txt").read_text(encoding="utf-8")
    pinned: dict[str, tuple[str, set[str]]] = {}
    for block in text.replace("\\\n", " ").splitlines():
        if not block.strip() or block.startswith("#"):
            continue
        requirement, *hashes = block.split()
        name, _, version = requirement.partition("==")
        pinned[name] = (version, {h.removeprefix("--hash=") for h in hashes})
    assert set(pinned) == {"psycopg", "psycopg-binary"}
    for name, (version, hashes) in pinned.items():
        assert version == known[name][0] and hashes and hashes <= known[name][1]
