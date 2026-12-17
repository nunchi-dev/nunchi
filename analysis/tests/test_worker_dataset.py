"""The dataset index: who is in it, who is forgotten, and what is counted over it."""

from __future__ import annotations

import contextlib
import itertools
import json
import logging
import random
import sqlite3
import time
from collections.abc import Iterator
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from worker_support import record, schema_problems, sha256

from nunchi_analysis.metrics import Observation, select_units, visitor_uniqueness
from nunchi_analysis.worker import dataset as dataset_module
from nunchi_analysis.worker import population
from nunchi_analysis.worker.backlog import Lane
from nunchi_analysis.worker.client import ConfigError, FeedItem
from nunchi_analysis.worker.dataset import Dataset
from nunchi_analysis.worker.population import MIN_COUNT, Population, Row, packed
from nunchi_analysis.worker.result import RECORDED_SIGNALS, Record
from nunchi_analysis.worker.sandbox import Terms
from nunchi_analysis.worker.stats import report_statistics

NOW = datetime.now(UTC)
TODAY = NOW.date()
VISITOR = "v_" + "c" * 32


def item(sid: str, kind: str = "sealed", manifest: str | None = "m1", contributes: bool = True):
    return FeedItem(sid=sid, type=kind, manifest=manifest, contributes=contributes)


def recent(name: str = "a", days: float = 0, **fields: Any) -> Record:
    at = (NOW - timedelta(days=days)).isoformat()
    return record(name, observed_at=at, **fields)


def contributed(dataset: Dataset, sid: str, what: Record | None = None) -> None:
    dataset.apply([item(sid)], f"cursor of {sid}")
    dataset.measured(sid, ["m1"], "i1", what or recent(sid))


@pytest.fixture(autouse=True)
def _no_waiting_for_the_disk(monkeypatch: pytest.MonkeyPatch) -> None:
    """The index waits for the disk with every commit, as it should; these tests need not."""
    connect = sqlite3.connect

    def hasty(*arguments: Any, **options: Any) -> sqlite3.Connection:
        db = connect(*arguments, **{**options, "timeout": 0.1})
        with contextlib.suppress(sqlite3.DatabaseError):  # no database, as the index will see
            db.execute("PRAGMA synchronous = OFF")
        return db

    monkeypatch.setattr(sqlite3, "connect", hasty)


@pytest.fixture(autouse=True)
def _no_old_count(monkeypatch: pytest.MonkeyPatch) -> None:
    """How long a count may be kept depends on how long it took, and on the clock."""
    monkeypatch.setattr(dataset_module, "_STALE_MAX", 0.0)


@pytest.fixture
def dataset() -> Iterator[Dataset]:
    one = Dataset()
    one.caught_up()
    yield one
    one.close()


def sessions(dataset: Dataset) -> set[str]:
    return {row.observation.session_id for row in dataset.rows()}


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """The clock of ``time.monotonic`` in the dataset."""
    now = [1000.0]

    class Time:
        time = staticmethod(time.time)

        @staticmethod
        def monotonic() -> float:
            return now[0]

    monkeypatch.setattr(dataset_module, "time", Time)
    return now


# ── Who is in it ────────────────────────────────────────────────────────────────────────────────


def test_contributed_sessions_alone_are_kept(dataset: Dataset) -> None:
    contributed(dataset, "s_in")
    dataset.apply([item("s_out", contributes=False)], "c")
    dataset.measured("s_out", ["m1"], "i1", recent())
    dataset.measured("s_unknown", ["m1"], "i1", recent())
    assert sessions(dataset) == {"s_in"} and len(dataset) == 1


@pytest.mark.parametrize(
    "last",
    [
        item("s_1", "deleted", None, False),
        item("s_1", "contribution", "m1", False),
        item("s_1", "contribution", None, False),
        item("s_1", "sealed", "m2", False),
    ],
)
def test_who_leaves_is_forgotten(dataset: Dataset, last: FeedItem) -> None:
    contributed(dataset, "s_1")
    contributed(dataset, "s_2")
    dataset.apply([last], "c")
    assert sessions(dataset) == {"s_2"} and len(dataset) == 1
    dataset.measured("s_1", ["m1", "m2"], "i1", recent())  # an analysis that ends late
    assert sessions(dataset) == {"s_2"}
    assert dataset.take_due(Lane.FAST) is None


def test_a_page_of_the_feed_is_read_in_its_order(dataset: Dataset) -> None:
    dataset.apply([item("s_1"), item("s_1", "deleted", None, False)], "c1")
    assert len(dataset) == 0
    dataset.apply([item("s_1", contributes=False), item("s_1", "contribution")], "c2")
    assert len(dataset) == 1 and dataset.cursor == "c2"


def test_visits_that_do_not_contribute_are_not_written_down(
    tmp_path: Path, clock: list[float]
) -> None:
    """A write waits for the disk. After a restart their items are read again."""
    dataset = Dataset(tmp_path)
    contributed(dataset, "s_1")
    written = dataset._db.total_changes
    for number in range(50):
        dataset.apply([item(f"s_visit{number}", contributes=False)], f"c{number}")
    assert dataset._db.total_changes == written and dataset.cursor == "c49"
    clock[0] += 61
    dataset.apply([item("s_visit", contributes=False)], "c50")
    assert dataset._db.total_changes > written
    dataset.apply([item("s_visit", contributes=False)], "c51")
    dataset.apply([item("s_1", "deleted", None, False)], "c52")  # this one is
    dataset.close()
    dataset = Dataset(tmp_path)
    assert dataset.cursor == "c52" and len(dataset) == 0
    dataset.close()


def test_sessions_of_another_origin_are_not_counted(dataset: Dataset) -> None:
    contributed(dataset, "s_1", recent(origin="lab"))
    contributed(dataset, "s_2", recent(origin="synthetic"))
    assert not dataset.rows() and dataset.take_due(Lane.FAST) is None
    with pytest.raises(ConfigError):
        Dataset(origin="visitor")


def test_the_index_is_bounded(caplog: pytest.LogCaptureFixture) -> None:
    dataset = Dataset(max_sessions=2)
    dataset.apply([item(f"s_{n}") for n in range(4)], "c")
    assert len(dataset) == 2 and "full" in caplog.text
    dataset.apply([item("s_0", "deleted", None, False), item("s_9")], "c")
    assert len(dataset) == 2


# ── Measuring ───────────────────────────────────────────────────────────────────────────────────


def test_a_contributed_session_is_measured_unless_its_analysis_came_first(
    dataset: Dataset, clock: list[float]
) -> None:
    dataset.apply([item("s_1"), item("s_2")], "c")
    dataset.measured("s_1", ["m1", "m2"], "i1", recent())
    assert dataset.take_due(Lane.FAST) is None and dataset.waiting() == 1
    clock[0] += 11
    assert dataset.take_due(Lane.FAST) == "s_2"
    assert dataset.take_due(Lane.FAST) is None  # it is being measured
    dataset.apply([item("s_1", manifest="m2"), item("s_1", manifest="m1")], "c")  # its own seals
    clock[0] += 11
    assert dataset.take_due(Lane.FAST) is None


def test_a_session_that_was_sealed_again_is_measured_again(
    dataset: Dataset, clock: list[float]
) -> None:
    contributed(dataset, "s_1")
    dataset.apply([item("s_1", manifest="m3")], "c")
    assert sessions(dataset) == {"s_1"}  # it counts for what it was meanwhile
    clock[0] += 11
    assert dataset.take_due(Lane.FAST) == "s_1"
    assert not dataset.unchanged("s_1", "i3")
    assert dataset.unchanged("s_1", "i1")  # the same evidence: nothing to do
    dataset.renewed("s_1", "m3", "i1", Terms(None, "visitor"))
    clock[0] += 1000
    assert dataset.take_due(Lane.FAST) is None


def test_an_analysis_of_an_older_bundle_is_not_the_last_word(
    dataset: Dataset, clock: list[float]
) -> None:
    dataset.apply([item("s_1", manifest="m1"), item("s_1", manifest="m2")], "c")
    dataset.measured("s_1", ["m1"], "i1", recent())
    assert sessions(dataset) == {"s_1"}
    clock[0] += 11
    assert dataset.take_due(Lane.FAST) == "s_1"


def test_a_session_that_cannot_be_measured_is_left_alone(
    dataset: Dataset, clock: list[float]
) -> None:
    dataset.apply([item("s_1")], "c")
    tries = []
    for _ in range(2000):
        clock[0] += 60
        if dataset.take_due(Lane.FAST):
            tries.append(clock[0])
            dataset.unmeasured("s_1")
    gaps = [b - a for a, b in itertools.pairwise(tries)]
    assert gaps[:8] == [660, 1320, 2640, 5280, 10560, 21120, 21600, 21600]
    assert dataset.waiting() == 1  # it is never left out for good (c81-dataset-r3-2)
    dataset.apply([item("s_1", manifest="m2")], "c")
    clock[0] += 60
    assert dataset.take_due(Lane.FAST) == "s_1"
    dataset.unmeasured("s_1", lane=Lane.SLOW)
    assert dataset.take_due(Lane.FAST) is None
    assert dataset.take_due(Lane.SLOW) == "s_1"
    dataset.postpone("s_1", 30)
    clock[0] += 29
    assert dataset.take_due(Lane.SLOW) is None
    clock[0] += 2
    assert dataset.take_due(Lane.SLOW) == "s_1"
    dataset.unmeasured("s_1", lasting=True)
    assert not dataset.waiting()


def test_whoever_is_sealed_again_and_again_is_measured_all_the_same(
    dataset: Dataset, clock: list[float]
) -> None:
    taken = None
    for number in range(4):
        dataset.apply([item("s_1", manifest=f"m{number}")], "c")
        taken = taken or dataset.take_due(Lane.FAST)
        clock[0] += 4
    assert taken == "s_1"


def test_a_measurement_of_an_older_bundle_replaces_no_newer_one(
    dataset: Dataset, clock: list[float]
) -> None:
    dataset.apply([item("s_1", manifest="m1")], "c1")
    clock[0] += 11
    assert dataset.take_due(Lane.FAST) == "s_1"
    began = clock[0]  # a job measures m1, and takes long
    clock[0] += 1
    dataset.apply([item("s_1", manifest="m2")], "c2")
    clock[0] += 1
    dataset.measured("s_1", ["m2", "m3"], "i2", recent("b", full=True), since=clock[0])
    clock[0] += 1
    dataset.measured("s_1", ["m1"], "i1", recent("a", full=False), since=began)
    assert [row.observation.full for row in dataset.rows()] == [True]
    assert not dataset.waiting() and dataset.unchanged("s_1", "i2")


def test_a_bundle_that_was_exported_at_the_same_time_may_be_older(
    dataset: Dataset, clock: list[float]
) -> None:
    """On Windows, the clock may stand still while a job asks for a bundle and the feed names the
    next one."""
    dataset.apply([item("s_1", manifest="m1")], "c1")
    clock[0] += 11
    assert dataset.take_due(Lane.FAST) == "s_1"
    dataset.apply([item("s_1", manifest="m2")], "c2")
    dataset.measured("s_1", ["m1"], "i1", recent(), since=clock[0])
    clock[0] += 11
    assert dataset.take_due(Lane.FAST) == "s_1"


def test_a_bundle_that_was_exported_later_is_newer(dataset: Dataset, clock: list[float]) -> None:
    """Also when the feed has not named it yet."""
    contributed(dataset, "s_1", recent("a", full=False))
    clock[0] += 1
    dataset.measured("s_1", ["m2", "m3"], "i2", recent("b", full=True), since=clock[0])
    assert [row.observation.full for row in dataset.rows()] == [True]
    dataset.apply([item("s_1", manifest="m2"), item("s_1", manifest="m3")], "c")
    assert not dataset.waiting()


def test_the_retention_and_the_origin_are_those_of_the_newest_bundle(
    dataset: Dataset, clock: list[float]
) -> None:
    hour, month = (NOW + timedelta(hours=1)).isoformat(), (NOW + timedelta(days=30)).isoformat()

    def retain() -> float | None:
        session = dataset._sessions["s_1"]
        ((kept,),) = dataset._db.execute("SELECT retain FROM session")
        assert kept == session.retain
        return kept

    contributed(dataset, "s_1", recent(retain_until=hour))
    assert retain() == datetime.fromisoformat(hour).timestamp()
    began = clock[0]
    clock[0] += 1
    dataset.apply([item("s_1", manifest="m2")], "c")  # the visitor opts in: the same evidence
    clock[0] += 11
    assert dataset.take_due(Lane.FAST) == "s_1" and dataset.unchanged("s_1", "i1")
    dataset.renewed("s_1", "m2", "i1", Terms(month, "visitor"), since=clock[0])
    assert retain() == datetime.fromisoformat(month).timestamp() and not dataset.waiting()
    dataset.renewed("s_1", "m1", "i1", Terms(hour, "visitor"), since=began)  # it is older
    dataset.renewed("s_1", "m4", "i9", Terms(hour, "visitor"), since=clock[0])  # other evidence
    dataset.renewed("s_2", "m1", "i1", Terms(hour, "visitor"), since=clock[0])  # somebody else
    assert retain() == datetime.fromisoformat(month).timestamp()
    dataset.apply([item("s_1", manifest="m5")], "c")
    dataset.renewed("s_1", "m5", "i1", Terms(month, "lab"), since=clock[0])
    assert not dataset.rows() and not dataset.waiting()


def test_who_is_due_first_is_measured_first(dataset: Dataset, clock: list[float]) -> None:
    rng, taken = random.Random(3), 0
    for step in range(3000):
        sid = f"s_{rng.randrange(12)}"
        match rng.randrange(8):
            case 0:
                dataset.apply([item(sid, manifest=f"m{step}")], "c")
            case 1:
                dataset.apply([item(sid, "deleted", None, False)], "c")
            case 2:
                fault = rng.random() < 0.1
                dataset.unmeasured(sid, lane=rng.choice([None, *Lane]), own_fault=fault)
            case 3:
                dataset.postpone(sid, rng.randrange(60))
            case 4:
                clock[0] += rng.choice([0.5, 3, 11, 700])
            case _:
                lane = rng.choice(list(Lane))
                due = [
                    (d.given_up, d.at, s)
                    for s, d in dataset._due.items()
                    if d.lane is lane and d.at <= clock[0]
                ]
                found = dataset.take_due(lane)
                assert found == (min(due)[2] if due else None)
                taken += found is not None
    assert taken > 200


# ── When it is whole ────────────────────────────────────────────────────────────────────────────


ENDS = {
    "measured": lambda d: d.measured("s_1", ["m1"], "i1", recent()),
    "measured as it was": lambda d: d.measured("s_1", ["m0"], "i1", recent()),
    "of another origin": lambda d: d.measured("s_1", ["m1"], "i1", recent(origin="lab")),
    "its own fault": lambda d: d.unmeasured("s_1", own_fault=True),
    "never to be": lambda d: d.unmeasured("s_1", lasting=True),
    "its own, since others fare better": lambda d: [
        d.interrupted("s_1", 30, up=True, exported=float("inf")) for _ in range(3)
    ],
    "deleted": lambda d: d.apply([item("s_1", "deleted", None, False)], "c"),
    "not there": lambda d: d.forget("s_1"),
}


@pytest.mark.parametrize("end", list(ENDS))
def test_the_index_is_of_use_once_every_session_was_measured(
    dataset: Dataset, clock: list[float], end: str, caplog: pytest.LogCaptureFixture
) -> None:
    """Or given up on: none may hold it up for ever (analysis-worker-dataset-2, -flow-3)."""
    caplog.set_level(logging.INFO)
    dataset.reset()
    filled(dataset, 12)
    dataset.apply([item("s_1"), item("s_2")], "c")
    dataset.measured("s_2", ["m1"], "i1", recent())
    assert not dataset.usable
    dataset.caught_up()
    assert dataset.ready.is_set() and not dataset.usable
    assert "contributed sessions to measure first: 1" in caplog.text
    assert dataset.uniqueness("s_visitor", recent()) is None
    dataset.unmeasured("s_1", lane=Lane.SLOW)  # it is still to come
    dataset.unmeasured("s_1")  # the server's fault, it may be
    dataset.postpone("s_1", 30)
    dataset.interrupted("s_1", 30, up=True, exported=0)
    dataset.no_room("s_1", 30, rooms=1, misses=1)
    dataset.apply([item("s_1", manifest="m1")], "c")
    dataset.apply([item("s_later")], "c")  # it is no part of what is waited for
    dataset.caught_up()
    assert not dataset.usable
    ENDS[end](dataset)
    assert dataset.usable and "the dataset index is whole" in caplog.text
    assert dataset.uniqueness("s_visitor", recent()) is not None
    dataset.apply([item("s_even_later")], "c")
    dataset.caught_up()
    assert dataset.usable
    dataset.reset()
    assert not dataset.usable


@pytest.mark.parametrize("start", [346.655251808, 592.885994601, 85921.39])
@pytest.mark.parametrize("what", ["it cannot be measured", "the server fails"])
def test_the_index_waits_half_an_hour_for_a_session_that_may_be_measured_yet(
    dataset: Dataset, clock: list[float], what: str, start: float
) -> None:
    """A server that is in trouble for a while is no reason to count without what it has
    (c81-dataset-r2-1)."""
    clock[0] = start
    dataset.reset()
    dataset.apply([item("s_1")], "c")
    dataset.caught_up()
    began, tries = clock[0], 0
    while not dataset.usable:
        assert clock[0] - began < 3 * 3600
        clock[0] += 10
        if dataset.take_due(Lane.FAST):
            tries += 1
            if what == "it cannot be measured":
                dataset.unmeasured("s_1")
            else:
                dataset.interrupted("s_1", 30, up=True, exported=start - 1)
    assert tries >= 3 and 1800 <= clock[0] - began < 3600
    dataset.ready.clear()
    dataset.caught_up()
    assert dataset.usable and dataset.waiting() == 1  # it is tried again all the same


NEVER = float("-inf")


@pytest.mark.parametrize("up", [True, False])
def test_a_session_at_which_alone_the_server_fails_holds_up_nobody(
    tmp_path: Path, clock: list[float], up: bool
) -> None:
    """A bundle that the server cannot read, for one, also after a restart (c81-dataset-r3-1)."""
    dataset = Dataset(tmp_path)
    filled(dataset, 12)
    dataset.apply([item("s_1")], "c")
    dataset.caught_up()
    began, failures, exported = clock[0], 0, NEVER
    while not dataset.usable:
        assert clock[0] - began < 600
        clock[0] += 10
        if dataset.take_due(Lane.FAST):
            failures += 1
            dataset.interrupted("s_1", 30, up=up, exported=exported)
            if exported == NEVER:
                exported = clock[0] + 1  # another one is exported, once
    assert failures == (3 if up else 9)
    dataset.close()
    dataset = Dataset(tmp_path)
    dataset.caught_up()
    assert dataset.usable and dataset.take_due(Lane.FAST) == "s_1"  # it is tried again
    dataset.apply([item("s_1", manifest="m2")], "c")
    dataset.close()
    dataset = Dataset(tmp_path)
    dataset.caught_up()
    assert not dataset.usable  # there is new evidence
    dataset.close()


@pytest.mark.parametrize("how", ["lasting", "own_fault"])
def test_what_was_given_up_stays_so_after_a_restart(tmp_path: Path, how: str) -> None:
    dataset = Dataset(tmp_path)
    filled(dataset, 12)
    dataset.apply([item("s_1"), item("s_2")], "c")
    dataset.unmeasured("s_1", **{how: True})
    dataset.close()
    dataset = Dataset(tmp_path)
    dataset.caught_up()
    assert not dataset.usable and dataset.waiting() == 2
    dataset.measured("s_2", ["m1"], "i1", recent())
    assert dataset.usable and dataset.waiting() == 1
    dataset.measured("s_1", ["m1"], "i1", recent())
    dataset.close()
    dataset = Dataset(tmp_path)
    assert dataset.waiting() == 0 and len(dataset.rows()) == 14
    dataset.close()


@pytest.mark.parametrize("minutes", [60, 90, 600])
@pytest.mark.parametrize("what", ["no room", "no export"])
def test_trouble_that_is_everybodys_costs_no_session(
    dataset: Dataset, clock: list[float], what: str, minutes: int
) -> None:
    """However long it goes on (c81-dataset-r3-2)."""
    dataset.reset()
    names = [f"s_{number:02}" for number in range(50)]
    dataset.apply([item(sid) for sid in names], "c")
    dataset.caught_up()
    ends, misses = clock[0] + 60 * minutes, 0
    while clock[0] < ends:
        clock[0] += 5
        sid = dataset.take_due(Lane.FAST)
        if sid is None:
            continue
        if what == "no room":
            misses += 1
            dataset.no_room(sid, 10, rooms=0, misses=misses)
            assert not dataset.usable  # there is nothing in it
        else:
            dataset.interrupted(sid, 30, up=False, exported=NEVER)
    assert dataset.waiting() == 50
    while dataset.waiting():
        assert clock[0] < ends + (700 if what == "no room" else 6 * 3600 + 60)
        clock[0] += 5
        if sid := dataset.take_due(Lane.FAST):
            dataset.measured(sid, ["m1"], "i1", recent())
    assert sessions(dataset) == set(names) and dataset.usable


@pytest.mark.parametrize("others_measured", [True, False])
def test_a_session_that_alone_finds_no_room_holds_up_nobody(
    dataset: Dataset, clock: list[float], others_measured: bool
) -> None:
    """Unless the index measured nobody else: it is not to be whole with nothing in it (#90)."""
    dataset.apply([item("s_1"), item("s_2")], "c")
    dataset.ready.clear()
    dataset.caught_up()
    dataset.measured("s_2", ["m1"], "i1", recent())
    if not others_measured:
        dataset.forget("s_2")
    delays, much_later, usable, rooms = [], [], [], 0
    for misses, others in enumerate([False] * 4 + [True, False, True, True], 1):
        clock[0] += 10
        rooms += others  # another bundle found room since it found none last
        much_later.append(dataset.no_room("s_1", 10, rooms=rooms, misses=misses))
        delays.append(dataset._due["s_1"].at - clock[0])
        usable.append(dataset.usable)
    # Only the times after another bundle found room count: the first is nobody's fault.
    assert delays == [10, 10, 660, 660, 10, 660, 10, 660]
    assert much_later == [False, False, True, True, False, True, False, True]
    assert usable == [False] * 7 + [others_measured]
    assert dataset._due["s_1"].given_up is others_measured


EVERY_TEN_MINUTES = [600 * number + 7 for number in range(1, 144)]


@pytest.mark.parametrize(
    ("count", "hours", "rooms"),
    [
        (50, 3, [1800]),
        (50, 3, [1802, 3602]),  # off the grid of the tries
        (50, 3, EVERY_TEN_MINUTES),
        (50, 3, sorted(random.Random(81).uniform(0, 3 * 3600) for _ in range(40))),
        (50, 3, [60 * number + 7 for number in range(1, 180)]),
        (50, 24, EVERY_TEN_MINUTES),
        (10, 24, EVERY_TEN_MINUTES),
        (5, 6, EVERY_TEN_MINUTES),
        (2, 6, EVERY_TEN_MINUTES),
    ],
)
def test_bundles_that_find_room_now_and_then_are_not_the_fault_of_the_others(
    dataset: Dataset, clock: list[float], count: int, hours: int, rooms: list[float]
) -> None:
    """The directory is full, but for a moment now and then, when another bundle (a visitor's)
    finds room (c81-dataset-r3-2, #90). However long that goes on, and however few sessions there
    are, the index gives none up, and is not whole while it has measured none of them."""
    dataset.reset()
    names = [f"s_{number:02}" for number in range(count)]
    dataset.apply([item(sid) for sid in names], "c")
    dataset.caught_up()
    began, misses = clock[0], 0
    while clock[0] < began + hours * 3600:
        clock[0] += 5
        if sid := dataset.take_due(Lane.FAST):
            misses += 1
            found = sum(began + at < clock[0] for at in rooms)
            dataset.no_room(sid, 10, rooms=found, misses=misses)
        assert not dataset.usable
    assert not any(due.given_up for due in dataset._due.values())
    # Once there is room, the index is whole within the time that it waits.
    ends = clock[0] + dataset_module._RETRY + 5
    while dataset.waiting():
        assert clock[0] < ends
        clock[0] += 1
        if sid := dataset.take_due(Lane.FAST):
            dataset.measured(sid, ["m1"], "i1", recent())
    assert sessions(dataset) == set(names) and dataset.usable


@pytest.mark.parametrize("count", [5, 10, 50])
def test_the_index_fills_while_room_comes_now_and_then(
    dataset: Dataset, clock: list[float], count: int
) -> None:
    """The moments of room go to the sessions of the index, too (#90)."""
    dataset.reset()
    names = [f"s_{number:02}" for number in range(count)]
    dataset.apply([item(sid) for sid in names], "c")
    dataset.caught_up()
    began, rooms, misses, room = clock[0], 0, 0, False
    while dataset.waiting():
        assert clock[0] < began + 24 * 3600
        clock[0] += 5
        room = room or (clock[0] - began) % 600 < 5  # a moment of room, for the next bundle
        if sid := dataset.take_due(Lane.FAST):
            if room:
                rooms, room = rooms + 1, False
                dataset.measured(sid, ["m1"], "i1", recent())
            else:
                misses += 1
                dataset.no_room(sid, 10, rooms=rooms, misses=misses)
    assert sessions(dataset) == set(names) and dataset.usable


@pytest.mark.parametrize("bad", [1, 2, 5])
def test_sessions_that_alone_find_no_room_hold_up_nobody(
    dataset: Dataset, clock: list[float], bad: int
) -> None:
    """Visits keep finding room, and the other sessions of the index, too: these sessions do not
    fit (c81-dataset-r3-2). However many of them there are, they cost the index nothing."""
    dataset.reset()
    names = [f"s_bad{number}" for number in range(bad)]
    good = {f"s_good{number:02}" for number in range(10)}
    dataset.apply([item(sid) for sid in [*names, *sorted(good)]], "c")
    dataset.caught_up()
    began, rooms, misses = clock[0], 0, 0
    while not dataset.usable:
        assert clock[0] < began + 3600
        clock[0] += 5
        rooms += 1  # a visit found room
        if sid := dataset.take_due(Lane.FAST):
            if sid in good:
                rooms += 1
                dataset.measured(sid, ["m1"], "i1", recent())
            else:
                misses += 1
                dataset.no_room(sid, 10, rooms=rooms, misses=misses)
    assert sessions(dataset) == good
    assert all(dataset._due[sid].given_up for sid in names)


def starved(dataset: Dataset, clock: list[float], fits: str, steps: int = 2000) -> None:
    """Visits find room all the time, and so does the session ``fits``; the others never do."""
    rooms = misses = 0
    for _ in range(steps):
        clock[0] += 5
        rooms += 1  # a visit
        sid = dataset.take_due(Lane.FAST)
        if sid == fits:
            rooms += 1
            dataset.measured(sid, ["m1"], "i1", recent())
        elif sid is not None:
            misses += 1
            dataset.no_room(sid, 10, rooms=rooms, misses=misses)


def test_a_restart_gives_up_no_more_sessions_for_want_of_room(
    tmp_path: Path, clock: list[float]
) -> None:
    """The index remembers who it gave up for want of room: each restart would give up one more
    (#95 review)."""
    names = [f"s_{number}" for number in range(5)]
    for run in range(5):
        dataset = Dataset(tmp_path)
        if not run:
            dataset.apply([item(sid) for sid in names], "c")
        dataset.caught_up()
        starved(dataset, clock, "s_4")
        given_up = {sid for sid, due in dataset._due.items() if due.given_up}
        assert len(given_up) == 1 and given_up == dataset._crowded
        assert sessions(dataset) == {"s_4"} and not dataset.usable
        dataset.close()


@pytest.mark.parametrize("own_fault", [False, True])
def test_a_server_failure_does_not_make_room_for_one_given_up_for_want_of_it(
    tmp_path: Path, clock: list[float], own_fault: bool
) -> None:
    """Retried, it may meet a failure of the server: it is still given up for want of room, and
    no other is given up in its place, also after a restart (#95 second review)."""
    dataset = Dataset(tmp_path)
    dataset.apply([item(f"s_{number}") for number in range(3)], "c")
    dataset.caught_up()
    starved(dataset, clock, "s_2", steps=400)
    (crowded,) = dataset._crowded
    dataset.unmeasured(crowded, own_fault=own_fault)
    assert dataset._crowded == {crowded}
    dataset.close()
    dataset = Dataset(tmp_path)
    assert dataset._crowded == {crowded} and dataset._due[crowded].given_up
    dataset.caught_up()
    starved(dataset, clock, "s_2", steps=400)
    assert dataset._crowded == {crowded} and not dataset.usable
    dataset.unmeasured(crowded, lasting=True)  # given up for good: it counts no more
    assert not dataset._crowded
    dataset.close()


def test_a_session_given_up_for_another_reason_is_not_counted_as_crowded(tmp_path: Path) -> None:
    dataset = Dataset(tmp_path)
    dataset.apply([item(f"s_{number}") for number in range(3)], "c")
    dataset.caught_up()
    dataset.unmeasured("s_0", own_fault=True)
    assert not dataset._crowded
    dataset.close()
    dataset = Dataset(tmp_path)
    assert not dataset._crowded and dataset._due["s_0"].given_up
    dataset.close()


@pytest.mark.parametrize("lane", list(Lane))
def test_a_session_that_was_given_up_comes_after_those_that_are_waited_for(
    tmp_path: Path, clock: list[float], lane: Lane
) -> None:
    """There may be any number of them, each of which takes the slow lane a minute
    (c81-dataset-r4-2)."""
    dataset = Dataset(tmp_path)
    filled(dataset, 12)
    names = [f"s_bad{number:02}" for number in range(30)]
    dataset.apply([item(sid) for sid in names], "c")
    for sid in names:
        dataset.unmeasured(sid, own_fault=True)
    dataset.close()
    dataset = Dataset(tmp_path)
    dataset.apply([item("s_new")], "c")
    dataset.caught_up()
    clock[0] += 11
    if lane is Lane.SLOW:
        for sid in (*names, "s_new"):
            dataset.unmeasured(sid, lane=Lane.SLOW)
        clock[0] += 1
    assert dataset.take_due(lane) == "s_new"
    dataset.measured("s_new", ["m1"], "i1", recent())
    assert dataset.usable
    assert {dataset.take_due(lane) for _ in names} == set(names)  # they are tried again
    dataset.close()


@pytest.mark.parametrize(("tries", "seconds"), [(3, 600), (2, 4000)])
def test_neither_tries_nor_time_alone_make_the_index_go_without_a_session(
    dataset: Dataset, clock: list[float], tries: int, seconds: float
) -> None:
    dataset.reset()
    dataset.apply([item("s_1")], "c")
    dataset.caught_up()
    for _ in range(tries):
        dataset.unmeasured("s_1")
        clock[0] += seconds / (tries - 1)
    assert not dataset.usable


def test_the_index_waits_for_what_came_while_the_feed_could_not_be_read(
    dataset: Dataset, clock: list[float]
) -> None:
    """(c81-dataset-r2-2)"""
    filled(dataset, 12)
    assert dataset.usable
    dataset.ready.clear()
    assert not dataset.usable
    dataset.apply([item("s_1"), item("s_2"), item("s_3")], "c")
    dataset.unmeasured("s_2", own_fault=True)
    dataset.unmeasured("s_2")  # and whatever comes after
    dataset.unmeasured("s_3")
    dataset.caught_up()
    assert dataset.ready.is_set() and not dataset.usable
    assert dataset.uniqueness("s_visitor", recent()) is None
    dataset.measured("s_1", ["m1"], "i1", recent())
    assert not dataset.usable
    dataset.measured("s_3", ["m1"], "i1", recent())
    assert dataset.usable


def test_the_days_of_what_was_measured_are_told(dataset: Dataset) -> None:
    contributed(dataset, "s_1", recent(days=2))
    contributed(dataset, "s_2", recent(days=0))
    contributed(dataset, "s_3", recent(days=1, origin="lab"))
    assert dataset.arrived() == {TODAY - timedelta(days=2), TODAY}
    assert not dataset.arrived()


@pytest.mark.parametrize("evidence", ["new", "the same"])
def test_an_index_that_was_kept_lacks_what_was_sealed_meanwhile(
    tmp_path: Path, evidence: str
) -> None:
    first = Dataset(tmp_path)
    contributed(first, "s_1")
    contributed(first, "s_2")
    first.close()
    second = Dataset(tmp_path)
    second.apply([item("s_2", manifest="m2")], "c")
    second.caught_up()
    assert not second.usable
    if evidence == "new":
        second.measured("s_2", ["m2"], "i2", recent())
    else:
        second.renewed("s_2", "m2", "i1", Terms(None, "visitor"))
    assert second.usable
    second.close()


def test_slow_sessions_do_not_hold_up_the_index_for_hours(
    dataset: Dataset, clock: list[float]
) -> None:
    """Anyone may contribute any number of them, and the slow lane takes one at a time."""
    dataset.reset()
    names = [f"s_{number:02}" for number in range(50)]
    dataset.apply([item(sid) for sid in names], "c")
    dataset.caught_up()
    for sid in names:
        dataset.unmeasured(sid, lane=Lane.SLOW)
    clock[0] += 1
    measured = 0
    while not dataset.usable:
        sid = dataset.take_due(Lane.SLOW)
        assert sid is not None
        dataset.measured(sid, ["m1"], "i1", recent())
        measured += 1
    assert measured == 20 and dataset.waiting() == 30
    dataset.ready.clear()  # and not after an outage either
    dataset.caught_up()
    while not dataset.usable:
        sid = dataset.take_due(Lane.SLOW)
        assert sid is not None
        dataset.measured(sid, ["m1"], "i1", recent())
        measured += 1
    assert measured == 40 and dataset.waiting() == 10


# ── Forgetting for real ─────────────────────────────────────────────────────────────────────────


def stored(directory: Path) -> bytes:
    return b"".join(path.read_bytes() for path in directory.iterdir())


def test_the_index_outlives_a_restart(tmp_path: Path, clock: list[float]) -> None:
    first = Dataset(tmp_path)
    contributed(first, "s_1", recent("one", stored_ids=(VISITOR, "v_old")))
    first.apply([item("s_2"), item("s_3", manifest=None)], "cursor-2")
    expected = first.rows()
    first.close()
    second = Dataset(tmp_path)
    assert second.cursor == "cursor-2" and len(second) == 3
    assert second.rows() == expected
    assert not second.ready.is_set()
    assert second.take_due(Lane.FAST) == "s_2"  # not measured yet
    assert second.take_due(Lane.FAST) is None
    second.close()


@pytest.mark.parametrize("last", [item("s_1", "deleted", None, False), None])
def test_what_is_forgotten_is_gone_from_the_file(tmp_path: Path, last: FeedItem | None) -> None:
    """Also what was deleted while the worker was down, and what an expired cursor forgets."""
    dataset = Dataset(tmp_path)
    contributed(dataset, "s_1", recent("one", stored_ids=(VISITOR,)))
    contributed(dataset, "s_2", recent("two"))
    value = bytes.fromhex(sha256(b"one")[:32])
    dataset.close()
    assert b"s_1" in stored(tmp_path) and value in stored(tmp_path)
    dataset = Dataset(tmp_path)
    if last is not None:
        dataset.apply([last], "c")
        assert sessions(dataset) == {"s_2"}
    else:
        dataset.reset()
        assert not dataset.rows() and dataset.cursor == ""
    dataset.close()
    assert b"s_1" not in stored(tmp_path) and value not in stored(tmp_path)


def test_first_party_ids_are_not_written_down(tmp_path: Path) -> None:
    dataset = Dataset(tmp_path)
    contributed(dataset, "s_1", recent(stored_ids=(VISITOR,)))
    contributed(dataset, "s_2", recent(stored_ids=(VISITOR,)))
    one, two = (row.observation.stored_id for row in dataset.rows())
    assert one == two != VISITOR
    key = dataset._key
    dataset.reset()
    assert dataset._key != key  # so nothing that was kept elsewhere can be told to be of the same
    dataset.close()
    assert VISITOR.encode() not in stored(tmp_path) and key.hex().encode() not in stored(tmp_path)


def test_a_session_is_forgotten_when_its_retention_ends(dataset: Dataset) -> None:
    over = (NOW - timedelta(minutes=10)).isoformat()
    contributed(dataset, "s_old", recent(retain_until=over))
    contributed(dataset, "s_new", recent(retain_until=(NOW + timedelta(days=1)).isoformat()))
    contributed(dataset, "s_open", recent())
    dataset.expire()
    assert sessions(dataset) == {"s_new", "s_open"}
    assert not dataset.departed()


def test_withdrawals_are_told_from_the_end_of_the_retention(dataset: Dataset) -> None:
    ends = (NOW + timedelta(days=20)).isoformat()
    over = (NOW - timedelta(minutes=1)).isoformat()
    contributed(dataset, "s_1", recent(days=3, retain_until=ends))
    contributed(dataset, "s_2", recent(days=5, retain_until=ends))
    contributed(dataset, "s_3", recent(days=30, retain_until=over))
    dataset.apply([item("s_4")], "c")  # it was not measured: it counted for nothing
    dataset.apply([item(f"s_{n}", "deleted", None, False) for n in (1, 2, 3, 4)], "c")
    assert dataset.departed() == {"s_1", "s_2"}
    assert not dataset.departed()


@pytest.mark.parametrize("what", ["other layout", "damaged", "not a database"])
def test_a_file_that_is_no_use_is_begun_anew(
    tmp_path: Path, what: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    dataset = Dataset(tmp_path)
    for number in range(50):
        contributed(dataset, f"s_{number}")
    dataset.close()
    file = tmp_path / "dataset.sqlite3"
    if what == "other layout":
        monkeypatch.setattr(dataset_module, "LAYOUT", "another")
    elif what == "damaged":
        data = bytearray(file.read_bytes())
        data[4096:12288] = b"\x55" * 8192
        file.write_bytes(data)
    else:
        file.write_bytes(b"x" * 8192)
    dataset = Dataset(tmp_path)
    assert len(dataset) == 0 and dataset.cursor == ""
    contributed(dataset, "s_1")
    dataset.close()


def test_two_workers_do_not_share_an_index(tmp_path: Path) -> None:
    first = Dataset(tmp_path)
    contributed(first, "s_1")
    with pytest.raises(ConfigError, match="another worker"):
        Dataset(tmp_path)
    assert sessions(first) == {"s_1"}
    first.close()


def test_a_state_directory_that_cannot_be_used_is_refused(tmp_path: Path) -> None:
    (tmp_path / "file").write_text("x")
    with pytest.raises(ConfigError):
        Dataset(tmp_path / "file")


# ── Uniqueness ──────────────────────────────────────────────────────────────────────────────────


def filled(dataset: Dataset, count: int, **fields: Any) -> None:
    for number in range(count):
        contributed(dataset, f"s_{fields.get('os', 'windows')}_{number}", recent("a", **fields))


def test_uniqueness_is_null_below_ten_other_browsers(dataset: Dataset) -> None:
    filled(dataset, MIN_COUNT - 1)
    filled(dataset, MIN_COUNT - 1, os="android")  # too few to be named to anyone
    filled(dataset, 30, os="macos")
    filled(dataset, 30, os="linux", automation=True)
    assert dataset.uniqueness("s_visitor", recent()) is None
    assert dataset.uniqueness("s_visitor", recent(os="linux")) is None
    assert dataset.uniqueness("s_visitor", recent(os="other")) is None
    contributed(dataset, "s_tenth", recent("b"))
    found = dataset.uniqueness("s_visitor", recent())
    assert found is not None and (found["sampleSize"], found["matches"]) == (10, 9)
    assert found["oneIn"] == 11 / 10
    assert schema_problems(found, "visitor-report", "uniqueness") == []
    assert [(c["os"], c["sampleSize"]) for c in found["cohorts"]] == [
        ("macos", 30),
        ("windows", 10),
    ]
    assert found["dataset"]["origin"] == "opt-in"
    assert found["window"] == {
        "days": 30,
        "from": (TODAY - timedelta(days=29)).isoformat(),
        "to": TODAY.isoformat(),
    }


@pytest.mark.parametrize("own", ["session", "stored id", "older stored id"])
def test_the_visitor_is_not_compared_with_itself(dataset: Dataset, own: str) -> None:
    filled(dataset, MIN_COUNT - 1)
    ids = {"session": (), "stored id": (VISITOR,), "older stored id": ("v_old", VISITOR)}[own]
    visitor = recent(stored_ids=ids)
    sid = "s_mine" if own == "session" else "s_visitor"
    contributed(dataset, "s_mine", recent(stored_ids=ids[-1:]))
    assert dataset.uniqueness(sid, visitor) is None  # nine others
    contributed(dataset, "s_tenth", recent("b"))
    found = dataset.uniqueness(sid, visitor)
    assert found is not None and (found["sampleSize"], found["matches"]) == (10, 9)
    assert dataset.uniqueness("s_another", recent())["sampleSize"] == 11


@pytest.mark.parametrize(
    "fields",
    [
        {"full": False},
        {"fingerprints": {"browserFP": None, "deviceFP": None, "networkFP": None}},
        {"origin": "lab"},
    ],
)
def test_what_cannot_be_compared_is_not(dataset: Dataset, fields: dict[str, Any]) -> None:
    filled(dataset, 20)
    assert dataset.uniqueness("s_visitor", recent()) is not None
    assert dataset.uniqueness("s_visitor", recent(**fields)) is None


def test_nobody_is_compared_before_the_feed_was_read(tmp_path: Path) -> None:
    dataset = Dataset(tmp_path)
    filled(dataset, 20)
    dataset.close()
    dataset = Dataset(tmp_path)
    assert len(dataset) == 20 and dataset.uniqueness("s_visitor", recent()) is None
    dataset.caught_up()
    assert dataset.uniqueness("s_visitor", recent()) is not None
    dataset.reset()
    assert dataset.uniqueness("s_visitor", recent()) is None
    dataset.close()


def test_who_left_is_counted_no_more(dataset: Dataset, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dataset_module, "_STALE_MAX", 10**9)
    filled(dataset, 12)
    assert dataset.uniqueness("s_visitor", recent())["sampleSize"] == 12
    dataset._cost = 10**9  # so that the count would be kept for a long time
    contributed(dataset, "s_new")
    assert dataset.uniqueness("s_visitor", recent())["sampleSize"] == 12
    dataset.apply([item("s_windows_0", "deleted", None, False)], "c")
    assert dataset.uniqueness("s_visitor", recent())["sampleSize"] == 12  # 13 less one
    dataset.apply([item("s_windows_1", "contribution", "m1", False)], "c")
    assert dataset.uniqueness("s_visitor", recent())["sampleSize"] == 11


def rows_of(observations: list[tuple[Observation, Record]]) -> list[Row]:
    return [Row(observation, *packed(what)) for observation, what in observations]


def test_the_figures_are_those_of_the_metrics() -> None:
    """``Population.compare`` against ``visitor_uniqueness``, on random datasets."""
    rng = random.Random(7)
    signals = RECORDED_SIGNALS[:4]
    compared = 0
    for _ in range(60):
        observed: list[tuple[Observation, Record]] = []
        for number in range(rng.randrange(5, 60)):
            ids = tuple(f"v_{rng.randrange(30)}" for _ in range(rng.randrange(3)))
            values = {
                signal_id: rng.choice([None, sha256(b"x")[:32], sha256(b"y")[:32]])
                for signal_id in signals
                if rng.random() < 0.9
            }
            browser = rng.choice([None, *(sha256(bytes([n]))[:32] for n in range(4))])
            what = record(
                os=rng.choice(["windows", "windows", "linux"]),
                full=rng.random() < 0.9,
                automation=rng.random() < 0.1,
                stored_ids=ids,
                signals=values,
                fingerprints={"browserFP": browser, "deviceFP": None, "networkFP": None},
            )
            at = datetime.combine(TODAY, datetime.min.time(), UTC) - timedelta(
                days=rng.randrange(40), seconds=rng.randrange(1000)
            )
            measurements = {**{s: v for s, v in values.items() if v}, "browserFP": browser}
            observation = Observation(
                session_id=f"s_{number}",
                observed_at=at,
                measurements=measurements,
                stored_id=ids[0] if ids else None,
                other_stored_ids=ids[1:],
                os=what.os,
                automation=what.automation,
                full=what.full,
            )
            observed.append((observation, what))
        counted = Population(rows_of(observed), TODAY)
        selection = select_units([o for o, _ in observed], window_days=30, to=TODAY)
        for observation, what in observed:
            found = counted.compare(
                what, session_id=observation.session_id, stored_ids=what.stored_ids[:1]
            )
            own = selection.key_of(
                stored_id=observation.stored_id, session_id=observation.session_id
            )
            expected = visitor_uniqueness(
                observation.measurements,
                selection.units,
                fingerprint="browserFP",
                os=what.os,
                signals=[s for s, v in what.signals.items() if v],
                exclude_unit=own,
            )
            if (
                expected.sample_size < MIN_COUNT
                or not what.full
                or not what.fingerprints["browserFP"]
            ):
                assert found is None
                continue
            compared += 1
            assert found is not None
            figures = {
                k: found[k] for k in ("matches", "oneIn", "os", "rarestSignals", "sampleSize")
            }
            assert {**figures, "algo": "visitor-uniqueness-v1"} == expected.as_dict()
    assert compared > 200


# ── The statistics ──────────────────────────────────────────────────────────────────────────────


def observed_rows(records: list[Record], at: date) -> list[Row]:
    noon = datetime(at.year, at.month, at.day, 12, tzinfo=UTC)
    return rows_of(
        [
            (
                Observation(
                    session_id=f"s_{number}",
                    observed_at=noon,
                    os=what.os,
                    automation=what.automation,
                    full=what.full,
                ),
                what,
            )
            for number, what in enumerate(records)
        ]
    )


def statistics(records: list[Record]) -> list[dict[str, Any]]:
    counted = Population(observed_rows(records, TODAY), TODAY)
    documents = report_statistics(counted, {"label": "Test", "origin": "opt-in"})
    return [json.loads(document) for document in documents]


def test_the_statistics_follow_their_schema() -> None:
    records = [recent(str(n % 3)) for n in range(40)] + [recent(os="macos") for _ in range(12)]
    documents = statistics(records)
    assert [d["fingerprint"]["id"] for d in documents] == ["browserFP", "deviceFP", "networkFP"]
    for document in documents:
        assert schema_problems(document, "report-stats") == []
        assert document["minCount"] == 10 and document["window"]["to"] == TODAY.isoformat()
        assert [c["os"] for c in document["cohorts"]] == ["windows", "macos"]
    assert schema_problems(statistics([])[0], "report-stats") == []


def test_the_statistics_keep_to_ten_browsers() -> None:
    first, second = RECORDED_SIGNALS[:2]
    other = next(rule.id for rule in population.RULES if rule.id != "ua-vs-platform")

    def one(value: str, **fields: Any) -> Record:
        digest = sha256(value.encode())[:32]
        values = {first: digest, second: digest if value == "rare" else None}
        return recent(signals=values, **fields)

    records = [one("common", rules={"ua-vs-platform": "hit"}) for _ in range(12)]
    records += [one("rare", rules={other: "pass"}) for _ in range(9)]
    records += [recent(signals={first: None}, rules={}) for _ in range(4)]  # it failed there
    records += [one("common", os="linux") for _ in range(9)]
    records += [one("common", automation=True) for _ in range(50)]
    document = statistics(records)[0]
    assert [c["sampleSize"] for c in document["cohorts"]] == [25]
    ((row,),) = [s["byOs"] for s in document["signals"] if s["signal"] == first]
    assert row["topValues"] == [{"label": sha256(b"common")[:12], "count": 12}]
    assert (row["otherCount"], row["sampleSize"], row["distinctValues"]) == (9, 21, 2)
    assert row["successRate"] == 21 / 25
    assert second not in {s["signal"] for s in document["signals"]}  # nine gave a value
    assert "linux" not in json.dumps(document)
    (rule,) = document["rules"]  # evaluated on twelve; the others were skipped or fewer
    assert rule["byOs"] == [{"os": "windows", "hits": 12, "evaluated": 12, "sampleSize": 25}]


def test_removal_is_of_the_signals_of_the_fingerprint() -> None:
    def one(number: int) -> Record:
        values = {"env.navigator": sha256(bytes([number]))[:32], "env.screen": "0" * 31 + "1"}
        return recent(
            signals=values,
            parts={"browserFP": values},
            fingerprints={
                "browserFP": values["env.navigator"],
                "deviceFP": None,
                "networkFP": None,
            },
        )

    browser, device, _ = statistics([one(n) for n in range(10)])
    removal = {s["signal"]: s["byOs"][0]["smr"] for s in browser["signals"]}
    assert removal == {"env.navigator": 1, "env.screen": 0}
    assert {s["byOs"][0]["smr"] for s in device["signals"]} == {None}


def test_a_row_is_as_long_as_its_layout() -> None:
    values, rules = packed(recent())
    assert len(values) == 16 * len(population._COLUMNS) and len(rules) == len(population.RULES)
    assert logging.getLogger("nunchi_analysis.worker.dataset").name  # its logs name no session
