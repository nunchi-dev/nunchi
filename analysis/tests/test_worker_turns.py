"""The networks take turns (issue #82): whoever opens many sessions from one network holds up its
own, and not the visitors of the others."""

from __future__ import annotations

import logging
import threading
from collections import Counter
from pathlib import Path
from random import Random
from typing import Any

import pytest
from worker_support import (
    CaptureServer,
    FakeAdmin,
    Visitor,
    build_server,
    bundle,
    eventually,
    working,
)

from nunchi_analysis.worker import backlog as backlog_module
from nunchi_analysis.worker import client as client_module
from nunchi_analysis.worker.backlog import Backlog, Lane
from nunchi_analysis.worker.client import AdminClient, Pending, Server, Unavailable

FLOOD = "5f0e1d2c3b4a5968"
"""The tag of the network that floods, as the capture server gives it: 16 hex digits."""


def tag(number: int) -> str:
    return f"{number:016x}"


def listed(sid: str, network: str = "", inputs: str = "i1", second: float = 0.0) -> Pending:
    """An item as the pending list has it, sealed so many seconds after nine."""
    item = {
        "sid": sid,
        "manifest": "m",
        "inputs": inputs,
        "sealedAt": f"2026-12-10T09:{int(second // 60):02}:{second % 60:06.3f}Z",
    }
    if network:
        item["network"] = network
    return client_module._pending(item)


def taken(backlog: Backlog, count: int = 1000) -> list[str]:
    """The sessions in the order in which the fast lane gives them, each analysed at once."""
    order = []
    while len(order) < count and (item := backlog.take(Lane.FAST, 0)) is not None:
        order.append(item.sid)
        backlog.done(item, item.inputs)
    return order


# ── What the issue is about ─────────────────────────────────────────────────────────────────────


def visits(random: Random) -> list[tuple[float, str, str, str]]:
    """A minute of visits: when each bundle is sealed, its session, the tag of its network and its
    inputs. Every visit seals an early bundle, and one with its payload a second later. One network
    opens the 600 sessions that ``POST /session`` allows it; one visitor a second comes from
    another network each, and every fifth of them from the same office."""
    sealed = []
    for number in range(600):
        at = 0.1 * number + random.uniform(0.0, 0.1)
        sealed += [(at + wait, f"s_flood{number:04}", FLOOD, what) for wait, what in PARTS]
    for number in range(60):
        at = number + random.uniform(0.0, 1.0)
        network = tag(1000) if number % 5 == 0 else tag(number)
        sealed += [(at + wait, f"s_visit{number:04}", network, what) for wait, what in PARTS]
    return sorted(sealed)


def hurried(random: Random, payload: float) -> list[tuple[float, str, str, str]]:
    """A minute in which one network opens fifteen sessions a second, more than two jobs analyse,
    each with its payload a second later, and a visitor a second comes from another network with
    the payload ``payload`` seconds after the early bundle."""
    sealed = []
    for number in range(900):
        at = number / 15 + random.uniform(0.0, 1 / 15)
        sealed += [(at + wait, f"s_flood{number:04}", FLOOD, what) for wait, what in PARTS]
    for number in range(60):
        at = number + random.uniform(0.0, 1.0)
        parts = ((0.0, "early"), (payload, "payload"))
        sealed += [(at + wait, f"s_visit{number:04}", tag(number), what) for wait, what in parts]
    return sorted(sealed)


def strangers(
    random: Random, tagged: bool, offices: int, again: float
) -> list[tuple[float, str, str, str]]:
    """A minute in which twelve sessions a second come from as many networks that the worker never
    saw, more than two jobs analyse, and visitors from ``offices`` offices, each of which comes
    back after ``again`` seconds. Without ``tagged``, the server gives no tags."""
    sealed = []
    for number in range(720):
        at = number / 12 + random.uniform(0.0, 1 / 12)
        network = tag(5000 + number) if tagged else ""
        sealed += [(at + wait, f"s_new{number:04}", network, what) for wait, what in PARTS]
    gap = again / offices
    for number in range(int(60 / gap)):
        at = number * gap + random.uniform(0.0, min(gap, 1.0))
        network = tag(100 + number % offices) if tagged else ""
        sealed += [(at + wait, f"s_visit{number:04}", network, what) for wait, what in PARTS]
    return sorted(sealed)


PARTS = ((0.0, "early"), (1.0, "payload"))
LOOK, ANALYSIS, JOBS, POLL = 0.005, 0.2, 2, 0.25
"""The seconds that a job takes to look at an early bundle and to analyse a payload, the default
``--jobs``, and the seconds between two reads of the pending list (``Settings.poll_pause``)."""


def at_work(
    monkeypatch: pytest.MonkeyPatch, sealed: list[tuple[float, str, str, str]], poll: float = 0.0
) -> dict[str, float]:
    """Lets the jobs work on what is sealed, on a clock of its own, reading the pending list every
    ``poll`` seconds. Returns how long each session's payload waited for its analysis, from its
    seal to the upload."""
    now = [0.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: 1000.0 + now[0])
    backlog = Backlog()
    arrived = {sid: at for at, sid, _, what in sealed if what == "payload"}
    waited: dict[str, float] = {}
    free = [0.0] * JOBS
    busy: list[tuple[Pending, bool] | None] = [None] * JOBS
    coming = list(reversed(sealed))
    read = 0.0
    while len(waited) < len(arrived):
        assert now[0] < 600, "the worker lost a session"
        listing: dict[str, Pending] = {}  # the pending list names a session's last bundle
        while now[0] >= read and coming and coming[-1][0] <= now[0]:
            at, sid, network, what = coming.pop()
            listing[sid] = listed(sid, network, what, at)
        for item in listing.values():
            backlog.offer(item)
        for job in range(JOBS):
            if free[job] > now[0]:
                continue
            if (ended := busy[job]) is not None:
                item, early = ended
                if early:
                    backlog.wait_for_payload(item, 900.0)
                else:
                    backlog.done(item, item.inputs)
                    waited[item.sid] = now[0] - arrived[item.sid]
                busy[job] = None
            item = backlog.take(Lane.FAST, 0)
            if item is not None:
                early = item.inputs == "early"
                busy[job], free[job] = (item, early), now[0] + (LOOK if early else ANALYSIS)
        if now[0] >= read:
            read = now[0] + poll
        now[0] = round(now[0] + 0.005, 3)
    return waited


def test_a_flood_of_one_network_leaves_the_others_their_15_seconds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A page waits 15 seconds for its analysis. One network that opens all the sessions it may,
    each with an ordinary payload, takes all that two jobs do: the visitors of the other networks
    get theirs all the same, and its own sessions get theirs later."""
    waited = at_work(monkeypatch, visits(Random(82)))
    others = {sid: time for sid, time in waited.items() if sid.startswith("s_visit")}
    late = sorted(sid for sid, time in others.items() if time > 15.0)
    assert len(waited) == 660 and len(others) == 60  # nothing is lost
    assert not late, f"{len(late)} of 60 visitors of other networks waited more than 15 seconds"
    assert max(others.values()) < 2.0


def test_a_flood_is_no_worse_for_the_others_than_no_flood(monkeypatch: pytest.MonkeyPatch) -> None:
    """Without the flood, a visitor waits for the analysis itself and little more."""
    quiet = [visit for visit in visits(Random(82)) if visit[2] != FLOOD]
    calm = at_work(monkeypatch, quiet)
    flooded = at_work(monkeypatch, visits(Random(82)))
    assert max(calm.values()) < 0.5
    assert max(flooded[sid] - calm[sid] for sid in calm) < 0.5


@pytest.mark.parametrize("payload", [0.05, 0.1, 0.3])
def test_a_visitor_whose_payload_comes_soon_is_not_behind_the_flood(
    monkeypatch: pytest.MonkeyPatch, payload: float
) -> None:
    """A visitor whose payload is sealed before the worker looks at the early bundle has it
    analysed as a new session, and the flood's payloads are new evidence: the visitor takes its
    turn among the networks all the same. The flood's share of the turns holds it up for a second
    or two; behind the flood, it would wait for minutes."""
    waited = at_work(monkeypatch, hurried(Random(82), payload), POLL)
    others = [time for sid, time in waited.items() if sid.startswith("s_visit")]
    assert len(waited) == 960 and len(others) == 60
    assert max(others) < 3.0


@pytest.mark.parametrize(("offices", "again"), [(12, 20.0), (5, 5.0), (1, 1.0)])
def test_visitors_of_known_networks_are_no_later_than_without_turns(
    monkeypatch: pytest.MonkeyPatch, offices: int, again: float
) -> None:
    """When networks that the worker never saw are more than it analyses, the offices that had a
    turn before wait about as long as they would without the turns, also one whose visitors come
    every five seconds: what a network sends makes it busy, and not its turns. So does a large
    office whose visitors come every second: it is busy, but alone it has turns enough. When a
    turn counted for as long as the worker remembers, a third more of them were late; when a
    network that had one in the last 15 seconds waited behind all that had none, half again more
    of the latter; when a busy network waited behind all others, most of the large office's."""
    for seed in (82, 83):
        late = []
        for tagged in (True, False):
            waited = at_work(monkeypatch, strangers(Random(seed), tagged, offices, again))
            visitors = [time for sid, time in waited.items() if sid.startswith("s_visit")]
            late.append(sum(time > 15.0 for time in visitors))
        assert late[0] <= late[1] + 2, f"{late[0]} visitors were late, {late[1]} without turns"


def test_the_worker_takes_a_session_from_each_network_in_turn(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """From the pending list to the uploads: three visitors who came before the flood are not the
    last to get their analysis, as the sessions sealed first were, and not even after the
    flood's last session once the flood's network has had its share of the turns (none here)."""
    monkeypatch.setattr(backlog_module, "_ALLOWED", 0)
    caplog.set_level(logging.DEBUG)
    for number in range(3):
        api.seal(bundle(f"s_visit{number:05}"), network=tag(number + 1))
    for number in range(30):
        api.seal(bundle(f"s_flood{number:05}"), network=FLOOD)
    take, all_there = Backlog.take, threading.Event()

    def once_all_are_there(backlog: Backlog, lane: Lane, wait: float) -> Pending | None:
        if len(backlog) == 33:
            all_there.set()
        return take(backlog, lane, wait) if all_there.wait(0.05) else None

    monkeypatch.setattr(Backlog, "take", once_all_are_there)
    with working(api.url, tmp_path):
        eventually(lambda: len(api.uploads) >= 6)
    first = [upload.sid for upload in api.uploads[:6]]
    assert first == [
        "s_visit00002",
        "s_visit00001",
        "s_visit00000",
        "s_flood00029",  # then its own sessions, the one sealed last first
        "s_flood00028",
        "s_flood00027",
    ]
    assert FLOOD not in caplog.text and tag(1) not in caplog.text  # a tag is in no log


# ── The order ───────────────────────────────────────────────────────────────────────────────────


@pytest.fixture
def all_busy(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every network that sends a bundle is busy and has no share of turns before it waits behind
    the others: the networks take turns from the first."""
    monkeypatch.setattr(backlog_module, "_BUSY", 0)
    monkeypatch.setattr(backlog_module, "_ALLOWED", 0)


def test_networks_that_are_not_busy_stand_as_without_networks() -> None:
    """Few bundles from each network: of all of them, new evidence and then the session sealed
    last, as if there were no networks."""
    backlog = Backlog()
    for second, sid, network in ((1, "s_b1", "b"), (2, "s_a2", "a"), (3, "s_a3", "a")):
        backlog.offer(listed(sid, network, second=second))
    assert taken(backlog, 1) == ["s_a3"]
    backlog.offer(listed("s_a4", "a", second=4))
    assert taken(backlog) == ["s_a4", "s_a2", "s_b1"]


def test_a_busy_network_waits_behind_the_others_once_it_had_its_share(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A network that sent more than ``_BUSY`` bundles in 15 seconds stands with the others for
    ``_ALLOWED`` turns, and then waits behind those that are not busy, even a visitor's that was
    sealed before all of them."""
    monkeypatch.setattr(backlog_module, "_ALLOWED", 2)
    backlog = Backlog()
    backlog.offer(listed("s_visit", "v", second=0))
    for number in range(backlog_module._BUSY + 1):
        backlog.offer(listed(f"s_flood{number:02}", FLOOD, second=1 + number))
    line = backlog._lines[Lane.FAST]
    assert line.busy(FLOOD) and not line.busy("v")
    assert taken(backlog, 4) == ["s_flood20", "s_flood19", "s_visit", "s_flood18"]


def test_the_busy_networks_share_their_turns(monkeypatch: pytest.MonkeyPatch) -> None:
    """Two networks that flood have half the turns each before they wait behind the others: many
    that flood at once do not take all the jobs between them."""
    monkeypatch.setattr(backlog_module, "_BUSY", 2)
    monkeypatch.setattr(backlog_module, "_ALLOWED", 4)
    backlog = Backlog()
    backlog.offer(listed("s_visit", "v", second=0))
    for number in range(1, 7):
        backlog.offer(listed(f"s_a{number}", "a", second=number))
        backlog.offer(listed(f"s_b{number}", "b", second=number + 0.5))
    assert taken(backlog, 6) == ["s_b6", "s_a6", "s_b5", "s_a5", "s_visit", "s_b4"]


def test_a_network_is_busy_by_what_it_sends_and_not_by_its_turns() -> None:
    """An office whose visitors come every five seconds has had turns, and its visitors waited;
    it is no busier for that, and its visitor of now stands with those of the networks that are
    new."""
    backlog = Backlog()
    for number in range(6):
        backlog.offer(listed(f"s_office{number}", "office", second=5 * number))
        backlog.offer(listed(f"s_new{number}", tag(number), second=5 * number + 1))
    assert taken(backlog, 3) == ["s_new5", "s_office5", "s_new4"]
    backlog.offer(listed("s_office6", "office", second=31))
    assert taken(backlog, 2) == ["s_office6", "s_office4"]


@pytest.mark.usefixtures("all_busy")
def test_networks_take_turns() -> None:
    """Of the busy networks, the one whose last turn is longest ago goes first, and one that had
    none before those that had; of one network, the session sealed last."""
    backlog = Backlog()
    for second, sid, network in (
        (1, "s_b1", "b"),
        (2, "s_a2", "a"),
        (3, "s_a3", "a"),
        (4, "s_c4", "c"),
        (5, "s_a5", "a"),
    ):
        backlog.offer(listed(sid, network, second=second))
    assert taken(backlog, 3) == ["s_a5", "s_c4", "s_b1"]
    backlog.offer(listed("s_d0", "d", second=0))  # of a network that had no turn yet
    backlog.offer(listed("s_c6", "c", second=6))
    backlog.offer(listed("s_b7", "b", second=7))
    assert taken(backlog) == ["s_d0", "s_a3", "s_c6", "s_b7", "s_a2"]


@pytest.mark.usefixtures("all_busy")
def test_new_evidence_takes_its_networks_turn() -> None:
    """New evidence and new sessions share the turns: a payload of a network that just had one waits
    for the other networks, as its new sessions do. Those whose time is over come last."""
    backlog = Backlog()
    for second, sid, network in ((1, "s_a1", "a"), (2, "s_a2", "a")):
        backlog.offer(listed(sid, network, "early", second))
        item = backlog.take(Lane.FAST, 0)
        assert item is not None
        backlog.wait_for_payload(item, 900.0)
    backlog.offer(listed("s_b3", "b", second=3))
    backlog.offer(listed("s_a1", "a", "payload", 4))
    backlog.offer(listed("s_a2", "a", "payload", 5))
    assert taken(backlog) == ["s_a2", "s_b3", "s_a1"]


def test_new_evidence_goes_first_among_networks_that_stand_alike() -> None:
    """A look at an early bundle takes milliseconds and is no turn: the network gets it back. Its
    payload then goes before a new session of a network that stands as it does."""
    backlog = Backlog()
    backlog.offer(listed("s_b1", "b", second=1))
    backlog.offer(listed("s_a2", "a", "early", 2))
    item = backlog.take(Lane.FAST, 0)
    assert item is not None and item.sid == "s_a2"
    backlog.wait_for_payload(item, 900.0)
    backlog.offer(listed("s_a2", "a", "payload", 3))
    assert taken(backlog) == ["s_a2", "s_b1"]


def test_the_evidence_of_a_visitor_goes_before_a_flood_of_payloads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A visitor whose payload comes soon after the early bundle is not behind the flood of a
    network that sends ordinary payloads: the flood has had its turn."""
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])
    backlog = Backlog()
    for number in range(5):
        backlog.offer(listed(f"s_busy{number}", FLOOD, second=number))
    assert taken(backlog, 1) == ["s_busy4"]
    backlog.offer(listed("s_visit", "v", "early", 5))
    item = backlog.take(Lane.FAST, 0)
    assert item is not None and item.sid == "s_visit"
    backlog.wait_for_payload(item, 900.0)
    for number in range(5, 8):
        backlog.offer(listed(f"s_busy{number}", FLOOD, "early", number + 0.5))
        backlog.offer(listed(f"s_busy{number}", FLOOD, "payload", number + 0.6))
    backlog.offer(listed("s_visit", "v", "payload", 9))
    assert taken(backlog, 2) == ["s_visit", "s_busy7"]


def test_a_network_is_busy_for_as_long_as_a_page_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    """A bundle counts toward its network's being busy for 15 seconds: a network that flooded
    long ago stands as one that is new to the worker."""
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(backlog_module, "_BUSY", 2)
    monkeypatch.setattr(backlog_module, "_ALLOWED", 0)
    backlog = Backlog()
    for number in range(3):
        backlog.offer(listed(f"s_known{number}", "known", second=number))
    assert taken(backlog) == ["s_known2", "s_known1", "s_known0"]
    for number in range(3):
        backlog.offer(listed(f"s_new{number}", tag(number), second=10 + number))
    backlog.offer(listed("s_known3", "known", second=20))
    assert taken(backlog, 1) == ["s_new2"]  # it is busy still
    now[0] += backlog_module._KEPT + 1.0
    backlog.offer(listed("s_known4", "known", second=21))
    assert taken(backlog) == ["s_known4", "s_known3", "s_new1", "s_new0"]


@pytest.mark.usefixtures("all_busy")
def test_sessions_without_a_tag_are_one_network() -> None:
    """A server that gives no tags gets the order that it got before: the session sealed last."""
    backlog = Backlog()
    for second in range(5):
        backlog.offer(listed(f"s_{second}", second=second))
    backlog.offer(listed("s_a", "a", second=2.5))
    assert taken(backlog) == ["s_4", "s_a", "s_3", "s_2", "s_1", "s_0"]


def test_a_session_is_of_the_network_that_the_list_names_last() -> None:
    """A server that starts again draws a new key, and names the sessions that wait with new
    tags."""
    backlog = Backlog()
    for second in range(3):
        backlog.offer(listed(f"s_{second}", "before", second=second))
    assert not backlog.offer(listed("s_1", "after", second=1))  # nothing new to analyse
    assert taken(backlog) == ["s_2", "s_1", "s_0"]
    assert len(backlog) == 0
    line = backlog._lines[Lane.FAST]
    assert not line._groups and not line._order and not line._items


@pytest.mark.usefixtures("all_busy")
def test_a_session_that_is_being_analysed_keeps_no_turn_of_its_network() -> None:
    """What cannot be taken now is passed over, in its network and with it."""
    backlog = Backlog()
    backlog.offer(listed("s_a1", "a", second=1))
    backlog.offer(listed("s_b2", "b", second=2))
    first = backlog.take(Lane.FAST, 0)
    assert first is not None and first.sid == "s_b2"
    backlog.offer(listed("s_b2", "b", "more", 3))  # new evidence, while it is analysed
    backlog.offer(listed("s_b0", "b", second=0))
    second = backlog.take(Lane.FAST, 0)
    assert second is not None and second.sid == "s_a1"
    third = backlog.take(Lane.FAST, 0)
    assert third is not None and third.sid == "s_b0"
    assert backlog.take(Lane.FAST, 0) is None
    backlog.done(first, "i1")
    assert taken(backlog) == ["s_b2"]


@pytest.mark.usefixtures("all_busy")
def test_each_lane_has_its_own_turns() -> None:
    backlog = Backlog()
    for second, sid, network in ((1, "s_a1", "a"), (2, "s_a2", "a"), (3, "s_b3", "b")):
        backlog.offer(listed(sid, network, second=second))
    for _ in range(2):
        item = backlog.take(Lane.FAST, 0)
        assert item is not None
        backlog.slow(item)  # too slow for the fast lane
    assert [item.sid for item in backlog._lines[Lane.SLOW]] == ["s_b3", "s_a2"]
    slow = backlog.take(Lane.SLOW, 0)
    assert slow is not None and slow.sid == "s_b3"
    assert taken(backlog) == ["s_a1"]


# ── Bounds ──────────────────────────────────────────────────────────────────────────────────────


@pytest.mark.usefixtures("all_busy")
def test_a_full_lane_drops_the_oldest_session_of_the_network_that_waits_most(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A network that fills a lane loses its own oldest sessions, which the pending list names
    again, and not the session of a visitor, even of a network that has just had its turn."""
    monkeypatch.setattr(backlog_module, "_WAITING_MAX", 4)
    backlog = Backlog()
    backlog.offer(listed("s_visit", "v", second=0))
    for second in range(1, 4):
        backlog.offer(listed(f"s_flood{second}", FLOOD, second=second))
    assert taken(backlog, 1) == ["s_flood3"]
    for second in range(4, 8):
        backlog.offer(listed(f"s_flood{second}", FLOOD, second=second))
    assert len(backlog) == 4
    assert taken(backlog) == ["s_visit", "s_flood7", "s_flood6", "s_flood5"]

    backlog = Backlog()
    for second in (1, 2):
        backlog.offer(listed(f"s_busy{second}", "busy", second=second))
    backlog.offer(listed("s_small20", "small", second=20))
    backlog.offer(listed("s_small21", "small", second=21))
    assert taken(backlog, 1) == ["s_small21"]  # the small network has had its turn
    backlog.offer(listed("s_busy30", "busy", second=30))
    backlog.offer(listed("s_busy31", "busy", second=31))
    assert sorted(taken(backlog)) == ["s_busy2", "s_busy30", "s_busy31", "s_small20"]


@pytest.mark.usefixtures("all_busy")
def test_the_turns_and_bundles_that_are_remembered_are_bounded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Every network that ever had a turn or sent a bundle is not kept: a network whose bundles
    are forgotten is not busy, and one whose turn is forgotten is as one that had none."""
    monkeypatch.setattr(backlog_module, "_REMEMBERED_MAX", 3)
    backlog = Backlog()
    for number in range(10):
        backlog.offer(listed(f"s_{number}a", tag(number), second=number))
        backlog.offer(listed(f"s_{number}b", tag(number), second=number + 0.5))
    line = backlog._lines[Lane.FAST]
    assert len(line._arrivals) == 3 and line._arrived == {tag(8): 1, tag(9): 2}
    # Those that are not busy go first, the session sealed last first; then the busy ones, the
    # one whose turn is longest ago first, and one that had none before.
    quiet = [f"s_{number}{part}" for number in range(7, -1, -1) for part in "ba"]
    assert taken(backlog) == [*quiet, "s_9b", "s_8b", "s_9a", "s_8a"]
    assert len(line._served) == 3
    assert not line._groups and not line._order


def test_a_lane_stays_in_order_whatever_happens(monkeypatch: pytest.MonkeyPatch) -> None:
    """Many offers, takes and ways back, at random: the line's books agree with each other, and
    every session that waits is given once."""
    monkeypatch.setattr(backlog_module, "_WAITING_MAX", 40)
    monkeypatch.setattr(backlog_module, "_REMEMBERED_MAX", 5)
    monkeypatch.setattr(backlog_module, "_BUSY", 1)
    monkeypatch.setattr(backlog_module, "_KEPT", 0.03)
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])
    random, backlog = Random(82), Backlog()
    held: list[Pending] = []
    for step in range(4000):
        now[0] += 0.01
        sid = f"s_{random.randrange(60)}"
        network = random.choice(["", "a", "b", "c", "d", "e", "f", "g", "h"])
        backlog.offer(listed(sid, network, random.choice(["i1", "i2", "i3"]), step / 100))
        if random.random() < 0.6 and (item := backlog.take(random.choice(list(Lane)), 0)):
            held.append(item)
        if held and random.random() < 0.6:
            item = held.pop(random.randrange(len(held)))
            end: Any = random.choice(["done", "later", "slow", "early", "park", "gone"])
            if end == "done":
                backlog.done(item, item.inputs)
            elif end == "later":
                backlog.later(item, random.choice([0.0, 0.05]))
            elif end == "slow":
                backlog.slow(item)
            elif end == "early":
                backlog.wait_for_payload(item, 0.2)
            elif end == "park":
                backlog.park(item, 0.2)
            elif backlog.interrupted(item, up=True, exported=0.0):
                backlog.park(item, 0.2)  # as the worker does at the third strike
        fast, slow = (set(backlog._lines[lane]._items) for lane in Lane)
        assert not fast & slow
        for line in backlog._lines.values():
            in_groups = sorted(sid for group in line._groups.values() for *_, sid in group)
            assert in_groups == sorted(line._items)
            assert len(line._order) == len(line._groups) and line._order == sorted(line._order)
            assert len(line._sizes) == len(line._groups) and line._sizes == sorted(line._sizes)
            assert all(group == sorted(group) for group in line._groups.values() if group)
            assert all(group for group in line._groups.values())
            assert len(line._served) <= 5 and len(line._arrivals) <= 5
            assert line._arrived == Counter(network for _, network in line._arrivals)
            assert line._order == sorted(line._key(*group) for group in line._groups)
            assert [item.sid for item in line] != [] or not line._items
            assert sorted(item.sid for item in line) == in_groups
    now[0] += 3600
    for item in held:
        backlog.done(item, item.inputs)
    rest = []
    for lane in Lane:
        while (item := backlog.take(lane, 0)) is not None:
            rest.append(item.sid)
    assert len(rest) == len(set(rest)) and len(backlog) == 0


def test_a_session_that_waits_in_the_slow_lane_stays_there_when_it_is_forgotten(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The sessions that were slow are remembered within bounds. One that is forgotten while it
    waits in the slow lane does not wait in the fast lane as well when new evidence comes."""
    monkeypatch.setattr(backlog_module, "_REMEMBERED_MAX", 1)
    backlog = Backlog()
    for sid in ("s_a", "s_b"):
        backlog.offer(listed(sid, "n", second=1))
        item = backlog.take(Lane.FAST, 0)
        assert item is not None and item.sid == sid
        backlog.slow(item)
    assert "s_a" not in backlog._slow
    backlog.offer(listed("s_a", "n", "i2", 2))
    assert len(backlog) == 2
    assert sorted(item.sid for item in backlog._lines[Lane.SLOW]) == ["s_a", "s_b"]
    assert not backlog._lines[Lane.FAST]._items


# ── The pending list ────────────────────────────────────────────────────────────────────────────


def test_the_pending_list_may_name_a_network() -> None:
    assert listed("s_1").network == ""
    assert listed("s_1", FLOOD).network == FLOOD
    assert listed("s_1", FLOOD) != listed("s_1")


@pytest.mark.parametrize("network", [7, None, ["a"], "", "x" * 65, "a b", "a\nb", "ä"])
def test_a_tag_that_is_none_is_a_malformed_answer(network: Any) -> None:
    """The tag is a key of the worker's books, and a server that sends anything else as one is not
    the capture server."""
    item = {"sid": "s_1", "manifest": "m", "inputs": "i", "sealedAt": "t", "network": network}
    with pytest.raises(Unavailable):
        client_module._pending(item)


def test_the_capture_server_names_the_network_of_its_sessions(
    tmp_path_factory: pytest.TempPathFactory, tmp_path: Path
) -> None:
    """The real server and the worker's reader of its list: two visits from one address have one
    tag, and another server has another tag for them. Skipped where no Go can build the server."""
    program = build_server(tmp_path_factory.mktemp("server"))
    if program is None:
        pytest.skip("no Go of the server's version")
    tags = []
    for number in range(2):
        with CaptureServer(program, tmp_path / f"data{number}") as server:
            for _ in range(2):
                Visitor(server).open()  # the server seals a bundle without a payload
            client = AdminClient(Server.at(server.admin_url))
            try:
                items = eventually(
                    lambda client=client: (
                        len(page := client.pending("", limit=100, wait=0.0).items) == 2 and page
                    )
                )
            finally:
                client.close()
            assert len({item.sid for item in items}) == 2
            assert items[0].network == items[1].network and len(items[0].network) == 16
            assert not [text for text in server.log if items[0].network in text]
            tags.append(items[0].network)
    assert tags[0] != tags[1]


@pytest.fixture
def api() -> Any:
    with FakeAdmin() as fake:
        yield fake
