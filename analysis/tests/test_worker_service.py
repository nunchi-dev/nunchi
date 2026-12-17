"""The worker at work on a fake admin API: every answer the real one may give, and worse."""

from __future__ import annotations

import errno
import io
import itertools
import json
import logging
import os
import re
import tarfile
import threading
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from synthetic import chrome_windows_session, signal
from worker_support import (
    Bundle,
    FakeAdmin,
    bundle,
    eventually,
    manifest_of,
    problem,
    record,
    schema_problems,
    session_files,
    tar_of,
    working,
)

from nunchi_analysis.worker import backlog as backlog_module
from nunchi_analysis.worker import client as client_module
from nunchi_analysis.worker import dataset as dataset_module
from nunchi_analysis.worker import service
from nunchi_analysis.worker import workdir as workdir_module
from nunchi_analysis.worker.backlog import PARK_SHORT, Backlog, Lane
from nunchi_analysis.worker.client import (
    ExportFailed,
    FeedItem,
    Page,
    Pending,
    Server,
    Unavailable,
    Unreachable,
)
from nunchi_analysis.worker.dataset import Dataset
from nunchi_analysis.worker.sandbox import Failed, Sandbox
from nunchi_analysis.worker.service import Settings, Worker, _Gate
from nunchi_analysis.worker.workdir import WorkDir

PENDING = "GET /admin/v1/analysis/pending"
FEED = "GET /admin/v1/bundles"
STATS = "PUT /admin/v1/stats"
TOKEN = "correct-horse-battery-staple-0123456789"
VISITOR = "v_" + "c" * 32
YESTERDAY = (datetime.now(UTC) - timedelta(days=1)).strftime("%Y-%m-%d")


@pytest.fixture
def api() -> Iterator[FakeAdmin]:
    with FakeAdmin() as fake:
        yield fake


def export(sid: str) -> str:
    return f"GET /admin/v1/bundles/{sid}"


def put(sid: str) -> str:
    return f"PUT /admin/v1/bundles/{sid}/derived"


def listed_again(api: FakeAdmin) -> None:
    """Waits until the pending list was read from its start a few times more. (With ``wait=0`` the
    worker does that all the time.)"""

    def reads() -> int:
        return sum("after" not in query for query, _ in api.asked(PENDING))

    before = reads()
    eventually(lambda: reads() >= before + 3)


def stale(item: Bundle) -> Bundle:
    """The bundle after another seal of the same evidence."""
    return bundle(item.sid, retainUntil="2098-01-01T00:00:00.000Z")


def at(days: float) -> dict[str, Any]:
    """The manifest fields of a session of some days ago."""
    when = datetime.now(UTC) - timedelta(days=days)
    text = when.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    ends = (when + timedelta(days=30)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return {"createdAt": text, "retainUntil": ends, "segments": [segment(text)]}


def segment(received_at: str) -> dict[str, Any]:
    payload_id = "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"
    return {"mode": "full", "payloadId": payload_id, "receivedAt": received_at}


# ── The hand-off ────────────────────────────────────────────────────────────────────────────────


def test_a_bundle_is_analysed_and_handed_back(api: FakeAdmin, tmp_path: Path) -> None:
    item = bundle("s_first0000")
    api.seal(item)
    with working(api.url, tmp_path):
        eventually(lambda: api.uploaded(item.sid))
        (first,) = api.uploaded(item.sid)
        # Verdicts, adapters and uniqueness come in one upload: a report has all of them or none.
        assert set(first.parts) == {
            "derived/fingerprints.json",
            "derived/anomalies.json",
            "derived/adapters.json",
            "index/uniqueness.json",
            "index/anomalies.json",
        }
        assert first.based_on == item.manifest
        assert first.parts["index/uniqueness.json"] == b"null\n"
        assert first.document("derived/fingerprints.json")["sessionId"] == item.sid
        api.seal(bundle("s_second000"))
        eventually(lambda: api.uploaded("s_second000"))
    assert len(api.uploads) == 2 and not api.pending
    assert all(int(query["wait"]) <= 30 for query, _ in api.asked(PENDING))


def early(sid: str) -> Bundle:
    """The seal of ``POST /session``, which every visit begins with."""
    files = session_files()
    del files["client/signals.jsonl"]
    return bundle(sid, files, segments=[])


def test_a_bundle_without_a_payload_waits_for_it(api: FakeAdmin, tmp_path: Path) -> None:
    """The report would show its empty verdicts beside the browser's values, and the page that
    sees them stop asking."""
    sid = "s_first0000"
    api.seal(early(sid))
    with working(api.url, tmp_path, again=0.2):
        eventually(lambda: api.asked(export(sid)))
        time.sleep(1.0)
        assert not api.uploads
        api.seal(bundle(sid))
        eventually(lambda: api.uploaded(sid))
    assert len(api.asked(export(sid))) == 2 and len(api.uploads) == 1
    verdicts = api.uploads[0].document("derived/anomalies.json")["verdicts"]
    assert verdicts["bot"]["outcome"] == "not-detected"


def test_a_visit_without_a_payload_is_analysed_in_the_end(api: FakeAdmin, tmp_path: Path) -> None:
    item = early("s_first0000")
    api.seal(item)
    with working(api.url, tmp_path, patience=1.0, again=0.1, wait=0):
        eventually(lambda: api.uploaded(item.sid))
    first, second = api.times[export(item.sid)]
    assert second - first > 0.95


@pytest.mark.parametrize("phase", ["exported", "waiting", "uploaded"])
def test_a_payload_that_comes_meanwhile_is_analysed_at_once(
    api: FakeAdmin, tmp_path: Path, phase: str
) -> None:
    """Whatever the worker does with the bundle before it: nothing of that one is stored."""
    old, new = early("s_first0000"), bundle("s_first0000")
    request = {"exported": export(old.sid), "waiting": export(old.sid), "uploaded": put(old.sid)}
    hold = threading.Event()
    if phase != "waiting":
        api.holds[request[phase]] = hold
    api.seal(old)
    patience = 0.0 if phase == "uploaded" else 900.0
    with working(api.url, tmp_path, patience=patience, again=0.2) as worker:
        eventually(lambda: api.asked(request[phase]))
        if phase == "waiting":
            eventually(lambda: old.sid in worker._backlog._resting)
        listed = len(api.asked(PENDING))
        api.seal(new)
        eventually(lambda: len(api.asked(PENDING)) > listed + 1)  # the list has named it
        assert phase == "waiting" or not api.uploads
        hold.set()
        eventually(lambda: api.uploaded(new.sid))
        time.sleep(0.5)
    (upload,) = api.uploads
    assert upload.based_on == new.manifest
    # And it is the analysis of that bundle, not the one that was ready for the bundle before it.
    layers = upload.document("derived/fingerprints.json")["layers"]
    assert layers["browserFP"]["value"] and layers["deviceFP"]["value"]
    assert not api.pending
    if phase == "uploaded":  # the upload for the old one was refused
        assert len(api.asked(put(old.sid))) == 2


@pytest.mark.parametrize("remembered", [50_000, 150])
def test_a_flood_of_visits_without_a_payload_holds_up_nobody(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, remembered: int
) -> None:
    """Each costs an export, and here they come faster than they can be exported. Also when there
    are more of them than the worker remembers."""
    api.pause = 0.08
    monkeypatch.setattr(backlog_module, "_REMEMBERED_MAX", remembered)
    monkeypatch.setattr(backlog_module, "_WAITING_MAX", remembered)
    files = {"network/dns.jsonl": b""}
    flood: list[str] = []
    visits = [f"s_visit{number:06}" for number in range(3)]
    enough = threading.Event()

    def pour() -> None:
        while not enough.wait(0.01):
            flood.append(f"s_flood{len(flood):06}")
            api.seal(bundle(flood[-1], files, segments=[]))

    def looked_at() -> set[str]:
        with api.lock:
            return {path.rpartition("/")[2] for _, path, _, _ in api.requests}

    with working(api.url, tmp_path, fast_timeout=60) as worker:
        pouring = threading.Thread(target=pour)
        pouring.start()
        try:
            for number, sid in enumerate(visits):
                # There are more of them than were looked at.
                eventually(lambda n=number: len(flood) > len(looked_at()) + 30 * (n + 1))
                api.seal(early(sid))
                listed = len(api.asked(PENDING))
                eventually(lambda n=listed: len(api.asked(PENDING)) > n + 1)  # it has named it
                before = list(flood)
                api.seal(bundle(sid))
                eventually(lambda sid=sid: api.uploaded(sid))
                assert not looked_at().issuperset(before), "it waited for all that came before it"
            eventually(lambda: len(flood) > 250)
        finally:
            enough.set()
            pouring.join()
        assert len(worker._backlog._resting) <= remembered
    assert {upload.sid for upload in api.uploads} == set(visits)
    assert all(len(api.asked(export(sid))) <= 1 for sid in flood)  # one look at each


def test_a_bundle_that_changes_is_exported_again(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    later: list[Pending] = []
    monkeypatch.setattr(Backlog, "later", lambda _, item, delay: later.append(item))
    item = bundle("s_first0000")
    api.seal(item)
    api.answer(put(item.sid), 409, b'{"code":"bundle-changed"}')
    with working(api.url, tmp_path):
        eventually(lambda: api.uploaded(item.sid))
        assert len(api.times[export(item.sid)]) == 2 and not later  # at once


def test_a_bundle_that_changed_meanwhile_is_uploaded_for_what_it_is(
    api: FakeAdmin, tmp_path: Path
) -> None:
    """The upload names the manifest of the export, whatever the list said."""
    old, new = bundle("s_first0000"), stale(bundle("s_first0000"))
    api.seal(new)
    number, _ = api.pending[new.sid]
    api.pending[new.sid] = (number, old)
    with working(api.url, tmp_path):
        eventually(lambda: api.uploaded(new.sid))
    assert api.uploads[0].based_on == new.manifest


def test_a_bundle_that_never_rests_does_not_hold_the_worker(api: FakeAdmin, tmp_path: Path) -> None:
    api.seal(bundle("s_restless0"))
    for _ in range(1000):
        api.answer(put("s_restless0"), 409)
    with working(api.url, tmp_path):
        eventually(lambda: len(api.asked(put("s_restless0"))) >= 3)
        api.seal(bundle("s_other0000"))
        eventually(lambda: api.uploaded("s_other0000"))
        time.sleep(1.0)
    first, *_, last = api.times[put("s_restless0")]
    assert len(api.asked(put("s_restless0"))) <= 3 * ((last - first) / 2 + 1)


@pytest.mark.parametrize("gone", ["export", "upload"])
def test_a_session_that_was_deleted_is_let_go(api: FakeAdmin, tmp_path: Path, gone: str) -> None:
    item = bundle("s_deleted00")
    api.seal(item, contributes=True)
    (api.answer(export(item.sid), 404) if gone == "export" else api.answer(put(item.sid), 404))
    if gone == "export":
        del api.bundles[item.sid]
    with working(api.url, tmp_path) as worker:
        eventually(lambda: api.asked(export(item.sid) if gone == "export" else put(item.sid)))
        eventually(lambda: len(worker._dataset) == 0)
        assert not api.uploads


@pytest.mark.parametrize("status", [400, 413, 422, 500])
def test_an_upload_that_is_refused_is_not_repeated(
    api: FakeAdmin, tmp_path: Path, status: int, caplog: pytest.LogCaptureFixture
) -> None:
    item = bundle("s_refused00")
    api.seal(item)
    for _ in range(100):
        api.answer(put(item.sid), status, b'{"code":"invalid-analysis"}')
    with working(api.url, tmp_path, again=0.2, wait=0):
        eventually(lambda: api.asked(put(item.sid)))
        api.seal(bundle("s_other0000"))
        eventually(lambda: api.uploaded("s_other0000"))
        listed_again(api)
    assert len(api.asked(put(item.sid))) == 1
    assert f"{status} invalid-analysis" in caplog.text


# ── Overload and restarts ───────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("status", [429, 503])
@pytest.mark.parametrize("where", ["pending", "export", "upload"])
def test_a_server_that_is_busy_is_left_alone(
    api: FakeAdmin, tmp_path: Path, status: int, where: str
) -> None:
    item = bundle("s_first0000")
    request = {"pending": PENDING, "export": export(item.sid), "upload": put(item.sid)}[where]
    api.seal(item)
    api.answer(request, status, Retry_After="1")  # by itself, the worker waits half of that
    with working(api.url, tmp_path):
        eventually(lambda: api.uploaded(item.sid))
    refused, again = api.times[request][:2]
    assert again - refused >= 0.95


@pytest.fixture
def gate(monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[_Gate, list[float]]]:
    """A gate, and the clock that it goes by."""
    now = [1000.0]
    monkeypatch.setattr(service.time, "monotonic", lambda: now[0])
    yield _Gate(threading.Event()), now


def pause(gate: _Gate, now: list[float]) -> float:
    """The seconds until the server is to be asked."""
    began = now[0]
    while gate.to_ask() is None:
        now[0] += 0.125
    return now[0] - began


def test_the_gate_opens_when_the_server_has_answered(
    gate: tuple[_Gate, list[float]], caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO)
    gate, now = gate
    assert gate.open and gate.wait() and gate.to_ask() is None
    before = gate.count
    for _ in range(3):  # each thread finds out for itself, and one says so
        gate.failed(Unavailable("no answer"))
    assert not gate.open and caplog.text.count("is not available") == 1
    assert pause(gate, now) == 0.5
    count = gate.to_ask()
    gate.failed(Unavailable("no answer"))  # to what another thread asked before
    gate.asked(count, None)
    assert not gate.open  # the answer may be one from before that
    gate.asked(gate.to_ask(), None)
    assert gate.open and gate.wait()
    gate.worked(before)  # it says nothing of now
    assert "available again" not in caplog.text
    gate.worked(gate.count)
    gate.worked(gate.count)
    assert caplog.text.count("is available again") == 1
    assert caplog.text.count("is not available") == 1


def test_the_pauses_of_the_gate_double_until_something_works(
    gate: tuple[_Gate, list[float]], caplog: pytest.LogCaptureFixture
) -> None:
    gate, now = gate
    gate.failed(Unavailable("no answer"))
    pauses = [pause(gate, now)]
    for error in (Unavailable("no answer"), Unavailable("429", retry_after=3.0), None):
        gate.asked(gate.to_ask(), error)
        if error is not None:
            pauses.append(pause(gate, now))
    assert gate.open
    for _ in range(4):  # it answers when it is asked, and fails at all else
        gate.failed(Unavailable("no answer"))
        pauses.append(pause(gate, now))
        gate.asked(gate.to_ask(), None)
    gate.worked(gate.count)
    gate.failed(Unavailable("503", retry_after=7.0))
    pauses.append(pause(gate, now))
    gate.failed(Unavailable("503", retry_after=2.0))
    pauses.append(pause(gate, now))
    assert pauses == [0.5, 1, 3, 4, 8, 10, 10, 7, 2]
    assert caplog.text.count("is not available") == 2  # once for each time that it doubles anew


def test_the_gate_lets_everybody_through_at_once() -> None:
    gate, went = _Gate(threading.Event()), []
    gate.failed(Unavailable("503"))
    threads = [threading.Thread(target=lambda: went.append(gate.wait())) for _ in range(3)]
    for thread in threads:
        thread.start()
    count = gate.wait_to_ask()
    assert count is not None and not went
    gate.asked(count, None)
    for thread in threads:
        thread.join(30)
    assert went == [True] * 3
    gate.failed(Unavailable("503"))
    gate._stop.set()
    assert gate.wait() is False and gate.wait_to_ask() is None


def test_a_server_that_goes_away_is_waited_for(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(service, "_BACKOFF_MAX", 0.5)
    api.seal(bundle("s_first0000"))
    api.down = problem(0, "")
    with working(api.url, tmp_path):
        eventually(lambda: len(api.asked(PENDING)) >= 6)
        assert len(api.asked(FEED)) <= 1  # one thread asks, for the list
        assert caplog.text.count("is not available") == 1  # not once per try
        api.down = None
        eventually(lambda: api.uploaded("s_first0000"))


@pytest.mark.parametrize("who", ["a job that is idle", "a job at rest", "the statistics"])
def test_whoever_finds_the_gate_closed_waits(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, who: str
) -> None:
    """Also one who was through it, and waited for something else since."""
    workers: list[service.Worker] = []
    closed: list[float] = []
    begin, take = service.Worker.__init__, Backlog.take
    rest, caught_up = service._Exports.wait, Dataset.caught_up

    def noted(worker: service.Worker, settings: Settings) -> None:
        begin(worker, settings)
        workers.append(worker)

    def close() -> None:
        if not closed:
            closed.append(time.monotonic())
            workers[0]._gate.failed(Unavailable("gone", retry_after=1.0))

    def take_late(backlog: Backlog, lane: Lane, wait: float) -> Pending | None:
        if who == "a job at rest" and wait:  # it takes none but after a rest
            time.sleep(0.01)
            return None
        item = take(backlog, lane, wait)
        if who == "a job that is idle" and item is not None and wait:
            close()
        return item

    def rest_late(exports: service._Exports) -> bool:
        fast = threading.current_thread().name == "job 1"
        if who == "a job at rest" and fast and len(workers[0]._backlog):
            close()
        return rest(exports)

    def catch_up_late(dataset: Dataset) -> None:
        caught_up(dataset)
        if who == "the statistics":
            close()

    monkeypatch.setattr(service.Worker, "__init__", noted)
    monkeypatch.setattr(Backlog, "take", take_late)
    monkeypatch.setattr(service._Exports, "wait", rest_late)
    monkeypatch.setattr(Dataset, "caught_up", catch_up_late)
    item = bundle("s_first0000")
    with working(api.url, tmp_path):
        eventually(lambda: closed or len(api.asked(FEED)) > 3)
        api.seal(item)
        eventually(lambda: api.uploaded(item.sid))
        eventually(lambda: api.asked(STATS))
    first = api.times[STATS if who == "the statistics" else export(item.sid)][0]
    assert closed and first - closed[0] >= 0.95


@pytest.mark.parametrize("status", [0, 429, 503])
def test_an_outage_costs_nobody_anything(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    """Nothing is tried while it goes on (c81-run-r4-1, -r4-2, c81-dataset-r4-1)."""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    monkeypatch.setattr(service, "_REFUSED_WAIT", 0.2)
    visits, due = ([f"s_{what}{n:06}" for n in range(3)] for what in ("visit", "due00"))
    for sid in (*visits, *due):
        api.trouble[export(sid)] = status
        api.seal(bundle(sid), contributes=sid in due, pending=sid in visits)

    def tried() -> int:
        return sum(len(api.asked(export(sid))) for sid in (*visits, *due))

    with working(api.url, tmp_path, jobs=2) as worker:
        eventually(tried)
        api.down = problem(status, "")
        time.sleep(0.5)  # what is under way ends
        before = tried()
        time.sleep(3.0)
        assert tried() == before and not worker._dataset.usable
        with api.lock:
            api.trouble.clear()
            api.down = None
        eventually(lambda: all(api.uploaded(sid) for sid in visits))
        eventually(lambda: len(worker._dataset.rows()) == 3)
        eventually(lambda: not worker._backlog._strikes and not worker._backlog._resting)


def test_an_hour_without_the_server_counts_against_nobody(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """With the real pauses, on a clock of its own."""
    now, ends, tried = [1000.0], 1000.0 + 3600, []
    worker = service.Worker(Settings(Server.at("http://127.0.0.1:9"), work_dir=tmp_path))
    backlog, dataset = worker._backlog, worker._dataset
    visits = [f"s_visit{number}" for number in range(3)]
    due = [f"s_due{number:02}" for number in range(12)]

    class Client:
        def pending(self, *_: Any, **__: Any) -> Page:
            if now[0] < ends:
                raise Unavailable("no answer")
            return Page((), "")

        def export(self, sid: str, *_: Any, **__: Any) -> Any:
            tried.append(sid)
            raise Unavailable("no answer")

    client: Any = Client()
    try:
        monkeypatch.setattr(service.time, "monotonic", lambda: now[0])
        dataset.apply([FeedItem(sid, "sealed", "m1", True) for sid in due], "c")
        dataset.caught_up()
        for sid in visits:
            backlog.offer(waits(sid))
        now[0] += 11
        # Two jobs are at work when it begins.
        item, sid = backlog.take(Lane.FAST, 0), dataset.take_due(Lane.FAST)
        assert item is not None and sid is not None
        worker._analyse(item, Lane.FAST, client, client)
        worker._measure(sid, Lane.FAST, client, client)
        while now[0] < ends:
            assert not worker._gate.open
            if (count := worker._gate.to_ask()) is not None:
                worker._ask_once(client, count)
            now[0] += 0.5
        now[0] += 11
        count = worker._gate.to_ask()
        assert count is not None
        worker._ask_once(client, count)
        assert worker._gate.open and tried == [item.sid, sid]
        assert not backlog._resting and not backlog._slow and not dataset.usable
        assert not any(d.given_up or d.attempts for d in dataset._due.values())
        assert {backlog.take(Lane.FAST, 0).sid for _ in visits} == set(visits)
        assert {dataset.take_due(Lane.FAST) for _ in due} == set(due)
        for sid in due:
            assert not dataset.usable
            dataset.measured(sid, ["m1"], "i1", record())
        assert dataset.usable
    finally:
        monkeypatch.undo()
        worker._shut()


def test_a_page_of_a_proxy_is_no_answer(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Or of any other program that is not the server (c81-run-r4-3)."""
    caplog.set_level(logging.INFO)
    api.down = 200, {"Content-Type": "text/html"}, b"<!doctype html><title>Sign in</title>"
    with working(api.url, tmp_path):
        eventually(lambda: len(api.requests) >= 2)
        time.sleep(3.0)  # it is asked after 0.5 s, 1, 2
        assert len(api.requests) <= 6
        assert caplog.text.count("is not available (the server's answer is not JSON)") == 1
        assert "available again" not in caplog.text
        api.down = None
        api.seal(bundle("s_first0000"))
        eventually(lambda: api.uploaded("s_first0000"))
        eventually(lambda: caplog.text.count("is available again") == 1)


def test_a_worker_may_give_up_a_server_that_is_gone(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """In the network of a container that was started anew, the server never comes back."""
    api.close()
    settings = Settings(server=Server.at(api.url), work_dir=tmp_path / "work", give_up=0.5)
    assert Worker(settings).run() == 1
    assert "no connection to the capture server for" in caplog.text


def test_a_worker_gives_up_a_server_that_went(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """From when it went, however long it was there before."""
    monkeypatch.setattr(service, "_BACKOFF_MAX", 0.5)
    api.seal(bundle("s_first0000"))
    with working(api.url, tmp_path, give_up=2.0) as worker:
        eventually(lambda: api.uploaded("s_first0000"))
        time.sleep(2.5)
        assert not worker._failed
        api.leave()
        went = time.monotonic()
        eventually(lambda: worker._failed)
        assert 2.0 <= time.monotonic() - went < 5.0
    assert "no connection to the capture server for" in caplog.text


@pytest.mark.parametrize(
    "answers",
    [
        "the list alone",
        "with a refusal",
        "with a refusal, after a time away",
        "with a request",
        "with an overload",
        "with nothing",
        "with nothing in time",
    ],
)
def test_a_server_that_takes_connections_is_not_gone(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    answers: str,
) -> None:
    """It is in the worker's network, and to start the worker again changes nothing."""
    monkeypatch.setattr(service, "_BACKOFF_MAX", 0.5)
    refusal = problem(401, "unauthorized")
    late = threading.Event()
    if answers == "the list alone":
        api.trouble = {FEED: 0, STATS: 0}
    elif answers == "with a refusal":
        api.down = refusal
    elif answers == "with a request":  # for patience
        api.down = 503, {"Content-Type": "application/problem+json", "Retry-After": "1"}, b"{}"
    elif answers == "with an overload":  # as a proxy says it, which asks for no patience
        api.down = problem(503, "")
    elif answers == "with nothing":  # it closes every connection
        api.down = problem(0, "")
    elif answers == "with nothing in time":
        monkeypatch.setattr(client_module, "_TIMEOUT", 0.3)
        api.holds = {PENDING: late}
    else:
        api.leave()
    try:
        with working(api.url, tmp_path, give_up=2.0) as worker:
            if answers == "with a refusal, after a time away":
                eventually(lambda: not worker._gate.open)
                api.down = refusal
                api.back()
            time.sleep(5.0)
            assert not worker._failed and not worker._stop.is_set()
            assert worker._gate.silence < 2.0
            if answers in ("with an overload", "with nothing", "with nothing in time"):
                assert not worker._gate.open  # nobody but who asks whether it is there gets by
    finally:
        late.set()
    assert "no connection to the capture server for" not in caplog.text


def test_the_silence_is_that_behind_a_closed_gate(gate: tuple[_Gate, list[float]]) -> None:
    gate, now = gate
    now[0] += 100
    assert gate.silence == 0  # nothing was asked for, and nothing has failed
    gate.failed(Unreachable("no connection"))
    now[0] += 5
    assert gate.silence == 5
    gate.failed(Unavailable("503", retry_after=100))  # it is there, and asks for patience
    assert gate.silence == 0
    now[0] += 103
    assert gate.silence == 3
    count = gate.to_ask()
    assert count is not None
    gate.failed(Unreachable("no connection"))  # to a request of before the asking
    gate.asked(count, None)  # it answered, and what failed meanwhile keeps the gate closed
    assert not gate.open and gate.silence == 0
    now[0] += 2
    assert gate.silence == 2
    gate.asked(gate.to_ask(), Unavailable("401 unauthorized"))  # it is there, and lets nobody in
    assert not gate.open and gate.silence == 0
    now[0] += 1
    count = gate.to_ask()
    assert count is not None
    gate.asked(count, None)
    now[0] += 50
    assert gate.open and gate.silence == 0
    gate.check()  # a request broke off
    now[0] += 4
    assert gate.silence == 4


@pytest.mark.parametrize(
    "failure",
    [
        Unavailable("no answer (TimeoutError)"),
        Unavailable("no answer (RemoteDisconnected)"),
        Unavailable("502"),
        Unavailable("the server's answer is not JSON"),
        ExportFailed("500 internal"),
    ],
    ids=str,
)
def test_only_a_server_that_cannot_be_connected_to_is_silent(
    gate: tuple[_Gate, list[float]], failure: Unavailable
) -> None:
    """Whatever else fails, something took the connection: the server's address is there."""
    gate, now = gate
    gate.failed(Unreachable("no connection"))
    for _ in range(8):
        now[0] += 10
        gate.asked(gate.to_ask(), Unreachable("no connection"))
    assert not gate.open and gate.silence == 80
    gate.failed(failure)  # to a request of another thread
    assert gate.silence == 0
    now[0] += 10
    gate.asked(gate.to_ask(), Unreachable("no connection"))
    assert gate.silence == 10
    now[0] += 10
    gate.asked(gate.to_ask(), failure)
    assert not gate.open and gate.silence == 0
    now[0] += 10
    assert gate.silence == 10


def test_a_request_for_patience_stands_when_the_server_answers_the_asking(
    gate: tuple[_Gate, list[float]],
) -> None:
    gate, now = gate
    gate.failed(Unavailable("no answer"))
    now[0] += 0.5
    count = gate.to_ask()
    assert count is not None
    gate.failed(Unavailable("503", retry_after=60.0))  # to a request of before the asking
    gate.asked(count, None)
    now[0] += 59
    assert not gate.open and gate.silence == 0
    now[0] += 3
    assert gate.silence == 2


def test_a_server_that_answers_the_list_alone_is_tried_ever_more_slowly(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO)
    api.trouble = {FEED: 0, STATS: 0}
    sids = [f"s_{number:08}" for number in range(30)]
    for sid in sids:
        api.trouble[export(sid)] = 0
        api.seal(bundle(sid))
    with working(api.url, tmp_path, jobs=2):
        eventually(lambda: any(api.asked(export(sid)) for sid in sids))
        time.sleep(4.0)
    # At first, and after 0.5 s, 1 and 2: each time by two jobs and for the feed.
    assert len(api.asked(FEED)) + sum(len(api.asked(export(sid))) for sid in sids) <= 12
    assert caplog.text.count("is not available") == 1 and "available again" not in caplog.text


@pytest.mark.parametrize("what", ["a visit", "a measurement", "the statistics", "the feed"])
def test_a_server_that_does_something_is_there_again(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    what: str,
) -> None:
    """The lists may not be answered for a long time: nothing is new."""
    monkeypatch.setattr(service, "_STATS_PAUSE", 0.0)
    monkeypatch.setattr(service, "_REFUSED_WAIT", 0.2)
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    caplog.set_level(logging.INFO)
    item = bundle("s_first0000", **at(0))
    if what == "the feed":
        api.answer(FEED, 503)
        monkeypatch.setattr(service, "report_statistics", lambda *_: ())
    else:
        api.answer(STATS if what == "the statistics" else export(item.sid), 503)
    with working(api.url, tmp_path, wait=60) as worker:
        if what in ("a visit", "a measurement"):
            eventually(lambda: len(api.stats) == 3)
            time.sleep(0.5)  # the lists are asked for, and wait
            api.seal(item, contributes=what == "a measurement", pending=what == "a visit")
        eventually(lambda: "the capture server is available again" in caplog.text, 20)
        assert worker._gate.open


def test_a_server_that_lost_its_state_is_begun_anew(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A restart with in-memory state: the sessions are gone, and so is the index of them."""
    monkeypatch.setattr(service, "_STATS_PAUSE", 0.0)
    for number in range(3):
        api.seal(bundle(f"s_old000000{number}", **at(1)), contributes=True)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: len(worker._dataset.rows()) == 3)
        eventually(lambda: len(api.stats) == 3)
        api.lose_state()
        eventually(lambda: len(worker._dataset) == 0)
        eventually(lambda: len(api.stats) == 6)  # the statistics were lost with it
        api.seal(bundle("s_new0000000"), contributes=True)
        eventually(lambda: api.uploaded("s_new0000000"))
        eventually(lambda: len(worker._dataset.rows()) == 1)


def test_what_the_list_named_before_is_tried_again_now_and_then(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(service, "PARK_SHORT", 0.3)
    item = bundle("s_first0000")
    api.seal(item)
    api.answer(put(item.sid), 500)
    with working(api.url, tmp_path, again=0.2, wait=0):
        eventually(lambda: api.uploaded(item.sid))
    cursors = [query.get("after", "") for query, _ in api.asked(PENDING)]
    assert "" in cursors[1:] and any(cursors)  # from the start, and from the cursor


def test_a_cursor_that_the_server_refuses_is_dropped(api: FakeAdmin, tmp_path: Path) -> None:
    api.seal(bundle("s_first0000"))
    with working(api.url, tmp_path):
        eventually(lambda: api.uploaded("s_first0000"))
        api.answer(PENDING, 400, b'{"code":"bad-cursor"}')
        api.answer(FEED, 400, b'{"code":"bad-cursor"}')
        api.seal(bundle("s_second000"))
        eventually(lambda: api.uploaded("s_second000"))


@pytest.mark.parametrize("status", [401, 403, 421])
def test_a_worker_that_is_not_let_in_says_so_and_waits(
    api: FakeAdmin, tmp_path: Path, status: int, caplog: pytest.LogCaptureFixture
) -> None:
    for request in (PENDING, FEED):
        for _ in range(100):
            api.answer(request, status, b'{"code":"unauthorized"}')
    with working(api.url, tmp_path, token=TOKEN):
        eventually(lambda: "refuses" in caplog.text)
        time.sleep(0.5)
    assert len(api.requests) <= 3
    assert TOKEN not in caplog.text


@pytest.mark.parametrize("others", [True, False])
@pytest.mark.parametrize("status", [0, 503])
def test_a_bundle_that_takes_the_server_down_does_so_three_times(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture, status: int, others: bool
) -> None:
    """Also when nobody else asks for anything (c81-run-r3-1)."""
    poison = bundle("s_poison0000")
    api.trouble[export(poison.sid)] = status
    visits = [f"s_other{number:05}" for number in range(4)]
    with working(api.url, tmp_path, again=600, wait=60):
        for number, sid in enumerate(visits):
            if others:
                api.seal(bundle(sid))
                eventually(lambda sid=sid: api.uploaded(sid))
            if number == 0:
                api.seal(poison)
            tries = min(number + 1, 3)
            eventually(lambda n=tries: len(api.asked(export(poison.sid))) >= n)
        eventually(lambda: "the server fails with it" in caplog.text)
        api.seal(bundle("s_last00000"))
        eventually(lambda: api.uploaded("s_last00000"))
    assert len(api.asked(export(poison.sid))) == 3


@pytest.mark.parametrize("gone", [0, 5, 8, 60])
def test_a_server_that_a_bundle_takes_down_is_asked_for_it_three_times(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gone: float
) -> None:
    """With the real pauses, on a clock of its own. Each time the bundle is asked for, the server
    is gone for a while. It makes no difference that it failed at other exports before."""
    now, back, taken_down = [1000.0], [0.0], []
    worker = service.Worker(Settings(Server.at("http://127.0.0.1:9"), work_dir=tmp_path))

    class Client:
        def pending(self, *_: Any, **__: Any) -> Page:
            if now[0] < back[0]:
                raise Unavailable("no answer")
            return Page((), "")

        def export(self, *_: Any, **__: Any) -> Any:
            assert now[0] >= back[0], "it was not there"
            taken_down.append(now[0])
            back[0] = now[0] + gone
            raise Unavailable("no answer")

    client: Any = Client()
    try:
        monkeypatch.setattr(service.time, "monotonic", lambda: now[0])
        worker._exports.failed(ExportFailed("500"))
        for _ in range(36_000):  # an hour
            now[0] += 0.1
            if (count := worker._gate.to_ask()) is not None:
                worker._ask_once(client, count)
            worker._backlog.offer(waits("s_poison"))
            for lane in Lane:
                if worker._gate.open and (item := worker._backlog.take(lane, 0.0)):
                    worker._analyse(item, lane, client, client)
    finally:
        monkeypatch.undo()
        worker._shut()
    assert len([at for at in taken_down if at < taken_down[0] + 600]) == 3
    assert len(taken_down) == 9  # after 10 minutes, and 20 more, again


@pytest.mark.parametrize("what", ["visit", "contribution"])
def test_a_bundle_that_the_server_breaks_off_does_not_hold_up_the_others(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    what: str,
) -> None:
    """The server does that when it finds a file of it damaged."""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    item = bundle("s_damaged00")
    digests = {"Nunchi_Manifest": item.manifest, "Nunchi_Analysis_Inputs": item.inputs}
    for _ in range(100):
        api.answer(export(item.sid), 200, item.tar[:3000], Cut="yes", **digests)
    api.seal(item, contributes=what == "contribution", pending=what == "visit")
    with working(api.url, tmp_path, again=0.2) as worker:
        if what == "visit":
            eventually(lambda: "s_damaged00 (the server fails with it)" in caplog.text)
        else:
            eventually(lambda: api.asked(export(item.sid)) and not worker._dataset.usable)
            time.sleep(0.5)
        api.seal(bundle("s_other0000"))
        eventually(lambda: api.uploaded("s_other0000"))
    assert len(api.asked(export(item.sid))) == (3 if what == "visit" else 1)
    assert "not available" not in caplog.text and not api.uploaded(item.sid)


# ── Hostile bundles ─────────────────────────────────────────────────────────────────────────────


def slow_session() -> dict[str, bytes]:
    """A session that takes seconds to analyse."""
    files = session_files([*chrome_windows_session(), signal("css.supports", {"a": "many"})])
    many = b"[" + b",".join([b"[]"] * 2_000_000) + b"]"
    records = files["client/signals.jsonl"].replace(b'"many"', many)
    return {**files, "client/signals.jsonl": records}


def evil_link() -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tar:
        info = tarfile.TarInfo("manifest.json")
        info.type, info.linkname = tarfile.SYMTYPE, "/etc/passwd"
        tar.addfile(info)
    return out.getvalue()


def test_bad_bundles_do_not_stop_the_others(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    good = bundle("s_model00000")
    bad = {
        "s_bad_empty0": b"",
        "s_bad_random": b"\xff" * 10_000,
        "s_bad_link00": evil_link(),
        "s_bad_other0": good.tar,
        "s_bad_cut000": bundle("s_bad_cut000").tar[:5000],
        "s_bad_json00": bundle("s_bad_json00", {"client/signals.jsonl": b"[" * 1000}).tar,
    }
    for sid, tar in bad.items():
        api.seal(Bundle(sid, bundle(sid).manifest, "0" * 64, tar))
    with working(api.url, tmp_path, again=0.2):
        api.seal(good)
        eventually(lambda: api.uploaded(good.sid))
        eventually(lambda: caplog.text.count("cannot analyse") == len(bad))
        api.seal(bundle("s_after00000"))
        eventually(lambda: api.uploaded("s_after00000"))
        time.sleep(1.0)
    assert {upload.sid for upload in api.uploads} == {good.sid, "s_after00000"}
    for sid in bad:
        assert len(api.asked(export(sid))) == 1, sid


def test_a_slow_bundle_holds_up_nobody(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The fast lane gives it up, and the slow lane takes its time with it."""
    slow = bundle("s_slow000000")
    analyse, others = Sandbox.analyse, threading.Event()

    def hard(box: Sandbox, *arguments: Any, **options: Any) -> Any:
        if options["session_id"] == slow.sid:
            if options["timeout"] == 5.5:
                raise Failed("timeout", transient=True)
            assert options["timeout"] == 120
            others.wait(60)
        return analyse(box, *arguments, **options)

    monkeypatch.setattr(Sandbox, "analyse", hard)
    api.seal(slow)
    with working(api.url, tmp_path, fast_timeout=5.5, timeout=120):
        eventually(lambda: len(api.asked(export(slow.sid))) == 2)
        api.seal(bundle("s_quick00000"))
        eventually(lambda: api.uploaded("s_quick00000"))
        assert not api.uploaded(slow.sid)
        others.set()
        eventually(lambda: api.uploaded(slow.sid))
    assert f"cannot analyse {slow.sid}" not in caplog.text


def test_a_bundle_that_takes_too_long_is_given_up(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    slow = bundle("s_slow000000", slow_session())
    api.seal(slow)
    with working(api.url, tmp_path, fast_timeout=0.1, timeout=0.2, again=0.2, wait=0):
        eventually(lambda: "cannot analyse s_slow000000 (timeout)" in caplog.text)
        listed_again(api)
    assert len(api.asked(export(slow.sid))) == 2  # once per lane


def test_a_large_bundle_goes_to_the_slow_lane_and_a_larger_one_nowhere(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    for name, size in (("s_large00000", 300_000), ("s_larger0000", 900_000)):
        api.seal(bundle(name, {**session_files(), "network/syn.pcapng": b"x" * size}))
    with working(api.url, tmp_path, fast_bundle=200_000, max_bundle=600_000, again=0.2, wait=0):
        eventually(lambda: api.uploaded("s_large00000"))
        eventually(lambda: "cannot analyse s_larger0000 (too large)" in caplog.text)
        listed_again(api)
    assert not api.uploaded("s_larger0000")
    # The server is told how much is wanted, so that it need not read a bundle to find out.
    for sid in ("s_large00000", "s_larger0000"):
        limits = [int(query["maxBytes"]) for query, _ in api.asked(export(sid))]
        assert limits == [200_000, 600_000]
    assert api.exported == {"s_large00000": 1}


def test_the_session_sealed_last_comes_first(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """In an overload, those are late for whom nobody waits any more."""
    for number in range(30):
        api.seal(bundle(f"s_{number:08}"))
    take, listed = Backlog.take, threading.Event()

    def once_all_are_there(backlog: Backlog, lane: Lane, wait: float) -> Pending | None:
        if len(backlog) == 30:
            listed.set()
        return take(backlog, lane, wait) if listed.wait(0.05) else None

    monkeypatch.setattr(Backlog, "take", once_all_are_there)
    with working(api.url, tmp_path):
        eventually(lambda: len(api.uploads) >= 10)
    first = [int(upload.sid[2:]) for upload in api.uploads[:10]]
    assert first == list(range(29, 19, -1))


# ── The dataset ─────────────────────────────────────────────────────────────────────────────────


def test_visitors_are_compared_with_those_who_contribute(api: FakeAdmin, tmp_path: Path) -> None:
    with working(api.url, tmp_path) as worker:
        for number in range(11):
            api.seal(bundle(f"s_in{number:08}", **at(0)), contributes=True)
            api.seal(bundle(f"s_out{number:07}", **at(0)))
        eventually(lambda: len(worker._dataset.rows()) == 11)
        api.seal(bundle("s_visitor00", **at(0)))
        eventually(lambda: api.uploaded("s_visitor00"))
        found = api.uploaded("s_visitor00")[0].document("index/uniqueness.json")
        assert schema_problems(found, "visitor-report", "uniqueness") == []
        assert (found["sampleSize"], found["matches"], found["oneIn"]) == (11, 11, 1)
        api.contribute("s_in00000000", False)
        api.delete("s_in00000001")
        eventually(lambda: len(worker._dataset) == 9)
        api.seal(bundle("s_visitor01", **at(0)))
        eventually(lambda: api.uploaded("s_visitor01"))
    assert api.uploaded("s_visitor01")[0].document("index/uniqueness.json") is None


def test_contributions_that_were_analysed_before_are_measured(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After a start without an index, for one."""
    monkeypatch.setattr("nunchi_analysis.worker.dataset._GRACE", 0.0)
    for number in range(3):
        api.seal(bundle(f"s_in{number:08}"), contributes=True, pending=False)
    api.seal(bundle("s_out00000000"), pending=False)
    with working(api.url, tmp_path, state_dir=tmp_path / "state") as worker:
        eventually(lambda: len(worker._dataset.rows()) == 3)
    assert not api.uploads and not api.asked(export("s_out00000000"))
    asked = len(api.requests)
    with working(api.url, tmp_path, state_dir=tmp_path / "state") as worker:
        eventually(lambda: worker._dataset.ready.is_set())
        assert len(worker._dataset.rows()) == 3
        time.sleep(1.0)
    assert not any("/bundles/" in path for _, path, _, _ in api.requests[asked:])


def test_who_left_while_the_worker_was_down_is_not_compared_with(
    api: FakeAdmin, tmp_path: Path
) -> None:
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(0)), contributes=True)
    with working(api.url, tmp_path, state_dir=tmp_path / "state") as worker:
        eventually(lambda: len(worker._dataset.rows()) == 12)
        eventually(lambda: not api.pending)
    for number in range(6):
        api.delete(f"s_in{number:08}")
    api.seal(bundle("s_visitor00", **at(0)))
    with working(api.url, tmp_path, state_dir=tmp_path / "state") as worker:
        eventually(lambda: api.uploaded("s_visitor00"))
        eventually(lambda: len(worker._dataset) == 6)
    assert api.uploaded("s_visitor00")[0].document("index/uniqueness.json") is None


@pytest.mark.parametrize("when", ["the upload", "the measurement"])
def test_a_contribution_during_the_analysis_is_kept_for_its_time(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, when: str
) -> None:
    """A visitor who comes back opts in: the same evidence, in a bundle that is kept for 30 days
    instead of an hour (analysis-worker-dataset-4, -contract-2)."""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    fields, hour = at(0), datetime.now(UTC) + timedelta(hours=1)
    visit = bundle("s_first0000", **{**fields, "retainUntil": hour.isoformat()})
    opted_in = bundle("s_first0000", **fields)
    assert visit.inputs == opted_in.inputs and visit.manifest != opted_in.manifest
    request = put(visit.sid) if when == "the upload" else export(visit.sid)
    hold = api.holds[request] = threading.Event()
    pending = when == "the upload"
    api.seal(visit, contributes=not pending, pending=pending)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: api.asked(request))
        api.seal(opted_in, contributes=True, pending=pending)
        sessions = worker._dataset._sessions
        eventually(
            lambda: visit.sid in sessions and sessions[visit.sid].manifest == opted_in.manifest
        )
        asked = len(api.asked(export(visit.sid)))
        hold.set()
        eventually(lambda: worker._dataset.rows() and not worker._dataset.waiting())
        assert len(api.asked(export(visit.sid))) == asked + 1  # for what its manifest says
        session = worker._dataset._sessions[visit.sid]
        assert session.retain is not None and session.retain > time.time() + 29 * 24 * 3600
        (row,) = worker._dataset._db.execute("SELECT stale, retain FROM session")
        assert row == (0, session.retain)


def test_a_measurement_that_ends_late_replaces_no_newer_one(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A visitor contributes before the payload is there, and it comes while the bundle without it
    is measured (analysis-worker-dataset-5)."""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    old, new = early("s_first0000"), bundle("s_first0000", **at(0))
    hold = threading.Event()
    api.holds[export(old.sid)] = hold
    api.seal(old, contributes=True, pending=False)
    with working(api.url, tmp_path, jobs=2) as worker:
        eventually(lambda: api.asked(export(old.sid)))  # a job measures it for the index
        with api.lock:
            api.holds.clear()  # it alone is held
        api.seal(new, contributes=True)
        eventually(lambda: api.uploaded(new.sid))
        eventually(lambda: [row.observation.full for row in worker._dataset.rows()] == [True])
        eventually(lambda: not worker._dataset.waiting())
        measured, ended = Dataset.measured, threading.Event()

        def noted(dataset: Dataset, *arguments: Any, **options: Any) -> None:
            measured(dataset, *arguments, **options)
            ended.set()

        monkeypatch.setattr(Dataset, "measured", noted)
        hold.set()
        eventually(ended.is_set)
        assert [row.observation.full for row in worker._dataset.rows()] == [True]


def test_whoever_is_kept_too_long_is_forgotten(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The feed should say when a retention ends; if it does not, the worker knows it."""
    monkeypatch.setattr(service, "_EXPIRY", 0.0)
    over = (datetime.now(UTC) - timedelta(minutes=4)).isoformat()
    api.seal(bundle("s_first0000", **{**at(1), "retainUntil": over}), contributes=True)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: worker._dataset.rows())
        monkeypatch.setattr(
            dataset_module.time, "time", lambda now=time.time: now() + 120, raising=True
        )
        eventually(lambda: len(worker._dataset) == 0)


def test_an_analysis_that_is_too_large_is_not_uploaded(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    assert service.MAX_UPLOAD == 32 * 1024 * 1024
    monkeypatch.setattr(service, "MAX_UPLOAD", 1000)
    api.seal(bundle("s_first0000"))
    with working(api.url, tmp_path):
        eventually(lambda: "cannot analyse s_first0000 (refused, 413" in caplog.text)
    assert not api.asked(put("s_first0000"))


# ── The statistics ──────────────────────────────────────────────────────────────────────────────


def test_the_statistics_of_the_last_complete_window_are_uploaded_once(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(service, "_STATS_PAUSE", 0.0)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True)
    api.seal(bundle("s_today00000", **at(0)), contributes=True)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: len(worker._dataset.rows()) == 13)
        eventually(lambda: len(api.stats) == 3)
        time.sleep(0.5)
        assert len(api.stats) == 3
        # One that leaves before its time leaves the statistics, too.
        api.contribute("s_in00000000", False)
        eventually(lambda: len(api.stats) == 6)
        api.contribute("s_today00000", False)  # it is in none of them
        eventually(lambda: len(worker._dataset) == 11)
        time.sleep(0.5)
        assert len(api.stats) == 6
    for document in api.stats:
        assert schema_problems(document, "report-stats") == []
        assert document["window"]["to"] == YESTERDAY and document["minCount"] == 10
    assert {d["fingerprint"]["id"] for d in api.stats[:3]} == {"browserFP", "deviceFP", "networkFP"}
    sizes = [[c["sampleSize"] for c in d["cohorts"]] for d in api.stats]
    assert sizes == [[12]] * 3 + [[11]] * 3


def test_nothing_is_said_of_a_part_of_the_dataset(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After a start without an index: until every session that contributed before is measured,
    there are no statistics, and no visitor is compared with the others
    (analysis-worker-dataset-2, analysis-worker-flow-3)."""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True, pending=False)
    hold = api.holds[export("s_in00000000")] = threading.Event()
    with working(api.url, tmp_path, jobs=2) as worker:
        eventually(lambda: len(worker._dataset.rows()) == 11)
        api.seal(bundle("s_visitor00", **at(0)))
        eventually(lambda: api.uploaded("s_visitor00"))
        time.sleep(0.5)  # the statistics are thought of many times
        assert not api.stats and not worker._dataset.usable
        hold.set()
        eventually(lambda: len(api.stats) == 3)
        api.seal(bundle("s_visitor01", **at(0)))
        eventually(lambda: api.uploaded("s_visitor01"))
    assert api.uploaded("s_visitor00")[0].document("index/uniqueness.json") is None
    assert api.uploaded("s_visitor01")[0].document("index/uniqueness.json")["sampleSize"] == 12
    assert [[c["sampleSize"] for c in d["cohorts"]] for d in api.stats] == [[12]] * 3


@pytest.mark.parametrize(("status", "tar"), [(413, b""), (404, b""), (200, b"no tar at all")])
def test_a_session_that_cannot_be_measured_holds_up_nobody(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: int, tar: bytes
) -> None:
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True, pending=False)
    digests = {"Nunchi_Manifest": "0" * 64, "Nunchi_Analysis_Inputs": "0" * 64}
    for _ in range(100):
        api.answer(export("s_in00000000"), status, tar, **digests)
    with working(api.url, tmp_path):
        eventually(lambda: len(api.stats) == 3)
    assert [[c["sampleSize"] for c in d["cohorts"]] for d in api.stats] == [[11]] * 3
    assert len(api.asked(export("s_in00000000"))) <= 2


@pytest.mark.parametrize("what", [500, 503, 0, "no room", "no room for two"])
def test_a_session_that_alone_is_trouble_holds_up_nobody(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, what: int | str
) -> None:
    """For the server, or the work directory (c81-dataset-r3-1, -r3-2)."""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    monkeypatch.setattr(service, "_BACKOFF_MAX", 0.3)
    monkeypatch.setattr(service, "_REFUSED_WAIT", 0.2)
    monkeypatch.setattr(service, "_DISK_WAIT", 0.2)
    monkeypatch.setattr(dataset_module, "_RETRY", 0.3)
    analyse, large, enough = Sandbox.analyse, "s_in00000000", threading.Event()

    def analyse_one(box: Sandbox, *arguments: Any, **options: Any) -> Any:
        if what == "no room" and options["session_id"] == large:
            raise Failed("disk", transient=True)
        if what == "no room for two" and options["session_id"] in (large, "s_in00000001"):
            raise Failed("disk", transient=True)
        return analyse(box, *arguments, **options)

    monkeypatch.setattr(Sandbox, "analyse", analyse_one)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True, pending=False)
    if isinstance(what, int):
        api.trouble[export(large)] = what

    def pour() -> None:  # visits, which find room
        number = 0
        while not enough.wait(0.2):
            number += 1
            api.seal(bundle(f"s_visit{number:06}"))

    pouring = threading.Thread(target=pour)
    with working(api.url, tmp_path, jobs=2) as worker:
        pouring.start()
        try:
            eventually(lambda: len(api.stats) == 3)
        finally:
            enough.set()
            pouring.join()
        bad = 2 if what == "no room for two" else 1
        assert worker._dataset.waiting() == bad  # it is tried again all the same
    assert [[c["sampleSize"] for c in d["cohorts"]] for d in api.stats] == [[12 - bad]] * 3


@pytest.mark.parametrize("visits", [False, True])
def test_a_full_work_directory_costs_the_index_no_session(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, visits: bool
) -> None:
    """Also when a visit finds room now and then (c81-dataset-r3-2, #90)."""
    monkeypatch.setattr(service, "_DISK_WAIT", 0.1)
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    monkeypatch.setattr(dataset_module, "_RETRY", 0.3)
    full, tries, analyse, enough = [True], [], Sandbox.analyse, threading.Event()
    visited = itertools.count()

    def analyse_one(box: Sandbox, *arguments: Any, **options: Any) -> Any:
        sid = options["session_id"]
        tries.append(sid)
        if full and not (sid.startswith("s_visit") and next(visited) % 4 == 0):
            raise Failed("disk", transient=True)
        return analyse(box, *arguments, **options)

    def pour() -> None:
        number = 0
        while not enough.wait(0.2):
            number += 1
            api.seal(bundle(f"s_visit{number:06}"))

    monkeypatch.setattr(Sandbox, "analyse", analyse_one)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True, pending=False)
    pouring = threading.Thread(target=pour)
    with working(api.url, tmp_path, jobs=2) as worker:
        if visits:
            pouring.start()
        try:
            eventually(lambda: len(tries) > 160)
            assert not worker._dataset.usable and not api.stats
            assert not any(due.given_up for due in worker._dataset._due.values())
            assert not visits or any(api.uploaded(sid) for sid in tries if "visit" in sid)
        finally:
            enough.set()
            if visits:
                pouring.join()
        full.clear()
        eventually(lambda: len(api.stats) == 3)
    assert [[c["sampleSize"] for c in d["cohorts"]] for d in api.stats] == [[12]] * 3


def test_a_session_that_takes_too_long_to_measure_holds_up_nobody(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    analyse, lanes = Sandbox.analyse, []

    def analyse_one(box: Sandbox, *arguments: Any, **options: Any) -> Any:
        if options["session_id"] == "s_in00000000":
            lanes.append(options["timeout"])
            raise Failed("timeout", transient=True)
        return analyse(box, *arguments, **options)

    monkeypatch.setattr(Sandbox, "analyse", analyse_one)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True, pending=False)
    with working(api.url, tmp_path, fast_timeout=5.5, timeout=55.0) as worker:
        eventually(lambda: len(api.stats) == 3)
        assert worker._dataset.waiting() == 1  # it is tried again all the same
    assert [[c["sampleSize"] for c in d["cohorts"]] for d in api.stats] == [[11]] * 3
    assert lanes == [5.5, 55.0]


@pytest.mark.parametrize("status", [500, 503])
def test_no_figure_is_of_what_a_failing_server_gives(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    status: int,
) -> None:
    """A server that fails for a while while the index is built (c81-dataset-r2-1)."""
    caplog.set_level(logging.INFO)
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    monkeypatch.setattr(service, "_BACKOFF_MAX", 0.3)
    monkeypatch.setattr(service, "_REFUSED_WAIT", 0.2)
    for number in range(12):
        sid = f"s_in{number:08}"
        api.seal(bundle(sid, **at(2)), contributes=True, pending=False)
        if number >= 4:
            api.answer(export(sid), status, b'{"code":"internal"}')
    with working(api.url, tmp_path, jobs=2) as worker:
        eventually(lambda: len(api.stats) == 3)
        assert worker._dataset.usable
    assert [[c["sampleSize"] for c in d["cohorts"]] for d in api.stats] == [[12]] * 3
    what = "the export of bundles" if status == 500 else "the capture server"
    assert f"{what} is not available ({status} internal)" in caplog.text
    assert f"{what} is available again" in caplog.text


def test_a_server_that_fails_at_exports_for_a_while_gets_its_time(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """It is not the bundles' fault. Nor is it to be asked all the time."""
    monkeypatch.setattr(service, "_BACKOFF_MAX", 0.6)
    monkeypatch.setattr(backlog_module, "_INTERRUPTED", 0.1)
    items = [bundle(f"s_{number:08}") for number in range(3)]
    for item in items:
        api.trouble[export(item.sid)] = 500
        api.seal(item)

    def exports() -> list[float]:
        with api.lock:
            return sorted(t for item in items for t in api.times.get(export(item.sid), []))

    with working(api.url, tmp_path, jobs=1):
        eventually(lambda: len(exports()) >= 6)  # all of them of one session, it may be
        with api.lock:
            api.trouble.clear()
        eventually(lambda: len(api.uploads) == 3)
    assert caplog.text.count("the export of bundles is not available") == 1
    assert "cannot analyse" not in caplog.text
    gaps = [b - a for a, b in itertools.pairwise(exports()[:6])]
    assert gaps[0] > 0.45 and min(gaps[1:]) > 0.55


@pytest.mark.parametrize("others", [True, False])
def test_a_bundle_that_the_server_fails_at_is_left_alone(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    others: bool,
) -> None:
    """It may be damaged there. When there is nothing else to export, that takes a while to find
    out."""
    monkeypatch.setattr(service, "_BACKOFF_MAX", 0.3)
    monkeypatch.setattr(backlog_module, "_INTERRUPTED", 0.1)
    poison = bundle("s_poison0000")
    api.trouble[export(poison.sid)] = 500
    enough = threading.Event()

    def pour() -> None:
        number = 0
        while not enough.wait(0.2):
            number += 1
            api.seal(bundle(f"s_other{number:05}"))

    api.seal(poison)
    pouring = threading.Thread(target=pour)
    with working(api.url, tmp_path, again=0.2, wait=0, jobs=2):
        try:
            if others:
                pouring.start()
            eventually(lambda: "s_poison0000 (the server fails with it)" in caplog.text)
        finally:
            enough.set()
            if others:
                pouring.join()
        listed_again(api)
    assert 3 <= len(api.asked(export(poison.sid))) <= 9


def test_what_was_contributed_while_the_feed_was_away_is_waited_for(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """(c81-dataset-r2-2)"""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    monkeypatch.setattr(service, "_BACKOFF_MAX", 0.3)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True, pending=False)
    hold = api.holds[export("s_late000000")] = threading.Event()
    with working(api.url, tmp_path, jobs=2) as worker:
        eventually(lambda: worker._dataset.usable and len(worker._dataset.rows()) == 12)
        api.trouble[FEED] = 503
        eventually(lambda: not worker._dataset.ready.is_set())
        api.seal(bundle("s_late000000", **at(1)), contributes=True, pending=False)
        del api.trouble[FEED]
        eventually(lambda: worker._dataset.ready.is_set())
        assert not worker._dataset.usable
        api.seal(bundle("s_visitor00", **at(0)))
        eventually(lambda: api.uploaded("s_visitor00"))
        hold.set()
        eventually(lambda: worker._dataset.usable)
        api.seal(bundle("s_visitor01", **at(0)))
        eventually(lambda: api.uploaded("s_visitor01"))
    assert api.uploaded("s_visitor00")[0].document("index/uniqueness.json") is None
    assert api.uploaded("s_visitor01")[0].document("index/uniqueness.json")["sampleSize"] == 13


@pytest.mark.parametrize("pause", [0.0, 1e6])
def test_a_session_that_is_measured_late_comes_into_the_statistics(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pause: float
) -> None:
    """One from just before midnight, for one, or one that could not be measured at first
    (c81-dataset-r2-1, -r2-2)."""
    assert service._LATE_PAUSE == 600
    monkeypatch.setattr(service, "_LATE_PAUSE", pause)
    monkeypatch.setattr(service, "_STATS_PAUSE", 0.0)
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True, pending=False)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: len(api.stats) >= 3)
        assert newest(api, 12)
        time.sleep(0.5)
        assert len(api.stats) <= 6  # once again at most, for what came in the same moment
        uploaded = len(api.stats)
        api.seal(bundle("s_today00000", **at(0)), contributes=True, pending=False)
        eventually(lambda: len(worker._dataset.rows()) == 13)
        time.sleep(0.5)
        assert len(api.stats) == uploaded  # it is in none of them
        api.seal(bundle("s_late000000", **at(1)), contributes=True, pending=False)
        eventually(lambda: len(worker._dataset.rows()) == 14)
        if pause:  # not again so soon
            time.sleep(0.5)
            assert len(api.stats) == uploaded == 3
        else:
            eventually(lambda: newest(api, 13))


def test_contributions_are_measured_one_after_the_other(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A job that has nothing else to do does not wait for a visitor first."""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    take, idle = Backlog.take, []

    def noted(backlog: Backlog, lane: Lane, wait: float) -> Pending | None:
        if lane is Lane.FAST and wait:
            idle.append(len(api.requests))
        return take(backlog, lane, wait)

    monkeypatch.setattr(Backlog, "take", noted)
    for number in range(10):
        api.seal(bundle(f"s_in{number:08}"), contributes=True, pending=False)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: len(worker._dataset.rows()) == 10)
        idle_times = len(idle)
        eventually(lambda: len(idle) > idle_times)
    exports = [n for n, (_, path, _, _) in enumerate(api.requests) if "/bundles/" in path]
    assert len(exports) == 10
    # It waited before the feed named them, or after the last of them, but not in between.
    assert not [n for n in idle if exports[0] < n <= exports[-1]]


def test_contributions_are_measured_in_the_rush_hour_too(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """There are always more visits than the worker can analyse, and it measures all the same."""
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    api.pause = 0.02
    for number in range(3):
        api.seal(bundle(f"s_in{number:08}"), contributes=True, pending=False)
    files = {"network/dns.jsonl": b""}
    poured, enough = 0, threading.Event()

    def pour() -> None:
        nonlocal poured
        while not enough.wait(0.002):
            poured += 1
            api.seal(bundle(f"s_flood{poured:06}", files, segments=[]))

    pouring = threading.Thread(target=pour)
    pouring.start()
    try:
        eventually(lambda: poured > 100)
        with working(api.url, tmp_path) as worker:
            eventually(lambda: len(worker._dataset.rows()) == 3)
            waiting = len(worker._backlog)
    finally:
        enough.set()
        pouring.join()
    assert waiting > 20, "there was nothing else to do"


@pytest.mark.parametrize(("status", "pause"), [(400, 0.0), (413, 0.0), (422, 0.0), (400, 1e6)])
def test_statistics_that_are_refused_for_good_are_not_repeated(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: int, pause: float
) -> None:
    """The others are sent all the same, and at once."""
    monkeypatch.setattr(service, "_STATS_PAUSE", pause)
    api.answer(STATS, status, b'{"code":"bad-stats"}')
    with working(api.url, tmp_path):
        eventually(lambda: len(api.stats) == 2)
        time.sleep(0.5)
    assert len(api.asked(STATS)) == 3
    assert [d["fingerprint"]["id"] for d in api.stats] == ["deviceFP", "networkFP"]


@pytest.mark.parametrize("status", [500, 401, 403, 408, 503, 0])
@pytest.mark.parametrize("when", ["the day is over", "a session was withdrawn"])
def test_statistics_that_are_refused_once_come_again(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: int, when: str
) -> None:
    """Above all those of which a session has withdrawn (analysis-worker-contract-1, -dataset-3 and
    -flow-6)."""
    monkeypatch.setattr(service, "_STATS_PAUSE", 0.0)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True)
    # The second of the three, twice: what a keepalive connection lost is asked for again at once.
    trouble = [(204, {}, b""), *[(status, {}, b'{"code":"internal"}')] * (1 if status else 2)]
    if when == "the day is over":
        trouble[0] = (status, {}, b"")  # the first one, and the second one
        api.answers[STATS] = trouble
    with working(api.url, tmp_path):
        eventually(lambda: len({d["fingerprint"]["id"] for d in api.stats}) == 3)
        if when == "a session was withdrawn":
            with api.lock:
                api.answers[STATS] = trouble[1:]
            api.contribute("s_in00000000", False)
            eventually(lambda: not api.answers[STATS])
        size = 12 if when == "the day is over" else 11
        latest = eventually(lambda: newest(api, size))
    assert latest == {"browserFP": size, "deviceFP": size, "networkFP": size}


def newest(api: FakeAdmin, size: int) -> dict[str, int] | None:
    """The sample size of the newest statistics of each fingerprint, once all have ``size``."""
    with api.lock:
        found = {d["fingerprint"]["id"]: d["cohorts"][0]["sampleSize"] for d in api.stats}
    return found if set(found.values()) == {size} else None


def test_statistics_that_took_long_to_store_come_again_soon(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The pause is for what their computation costs this worker (c81-dataset-r2-3)."""
    monkeypatch.setattr(service, "_STATS_PAUSE", 0.0)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(2)), contributes=True)
    hold = api.holds[STATS] = threading.Event()
    with working(api.url, tmp_path):
        eventually(lambda: api.asked(STATS))
        time.sleep(2.0)
        hold.set()
        eventually(lambda: newest(api, 12))
        api.contribute("s_in00000000", False)
        eventually(lambda: newest(api, 11), 30)  # twenty times those two seconds are more


def test_a_session_that_goes_on_after_midnight_leaves_the_statistics_too(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """They count it for the day before, and the index for today (analysis-worker-dataset-6)."""
    monkeypatch.setattr(service, "_STATS_PAUSE", 0.0)
    for number in range(12):
        api.seal(bundle(f"s_in{number:08}", **at(1)), contributes=True)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: len(api.stats) == 3)
        assert newest(api, 12)
        again = at(0)
        payload_id = "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0c"
        again["segments"] = [
            *at(1)["segments"],
            {**again["segments"][0], "payloadId": payload_id},
        ]
        api.seal(bundle("s_in00000000", **again), contributes=True)
        today = datetime.now(UTC).date()
        eventually(
            lambda: any(
                row.observation.observed_at.date() >= today for row in worker._dataset.rows()
            )
        )
        api.contribute("s_in00000000", False)
        eventually(lambda: newest(api, 11))


def test_the_index_is_ready_when_the_feed_was_read_to_its_end(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """And no page sooner: the last one may say who has left."""
    monkeypatch.setattr(service, "_FEED_PAGE", 2)
    caught_up, known = Dataset.caught_up, []

    def noted(dataset: Dataset) -> None:
        known.append(len(dataset))
        caught_up(dataset)

    monkeypatch.setattr(Dataset, "caught_up", noted)
    for number in range(5):
        api.seal(bundle(f"s_in{number:08}"), contributes=True)
    with working(api.url, tmp_path):
        eventually(lambda: known)
    assert known[0] == 5


def test_the_lists_are_not_asked_for_all_the_time(api: FakeAdmin, tmp_path: Path) -> None:
    """The server reads the whole pending list for each answer (analysis-worker-flow-4)."""
    assert Settings(Server.at(api.url)).poll_pause == 0.25
    assert Settings(Server.at(api.url)).feed_pause == 5.0
    enough = threading.Event()

    def pour() -> None:
        number = 0
        while not enough.wait(0.01):
            number += 1
            api.seal(bundle(f"s_flood{number:06}", {"network/dns.jsonl": b""}, segments=[]))

    pouring = threading.Thread(target=pour)
    pouring.start()
    try:
        with working(api.url, tmp_path, poll_pause=0.3, feed_pause=0.7):
            eventually(lambda: len(api.asked(PENDING)) > 5 and len(api.asked(FEED)) > 3)
    finally:
        enough.set()
        pouring.join()
    for request, pause in ((PENDING, 0.3), (FEED, 0.7)):
        times = api.times[request]
        gaps = [b - a for a, b in itertools.pairwise(times)]
        assert min(gaps) > pause - 0.05, request


# ── Logs, files and the end ─────────────────────────────────────────────────────────────────────


def test_the_logs_hold_no_secret(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    monkeypatch.setattr(service, "_FEED_WAIT", 0.1)
    raw = "a-raw-value-of-a-visitor"
    broken = {"client/signals.jsonl": json.dumps({"id": raw, raw: raw}).encode() + b"\n"}
    api.seal(bundle("s_broken0000", {**broken, "network/signals.jsonl": b'{"id":' + raw.encode()}))
    client = chrome_windows_session({"env.navigator": {"userAgent": raw}})
    api.seal(bundle("s_good000000", session_files(client, VISITOR)), contributes=True)
    api.answer(PENDING, 503, raw.encode())
    api.answer(FEED, 500, raw.encode())
    with working(api.url, tmp_path, token=TOKEN, state_dir=tmp_path / "state"):
        eventually(lambda: api.uploaded("s_good000000"), 60)
        eventually(lambda: "cannot analyse s_broken0000" in caplog.text)
    assert "analysed s_good000000 in" in caplog.text
    for secret in (TOKEN, raw, VISITOR):
        assert secret not in caplog.text
    kept = b"".join(p.read_bytes() for p in (tmp_path / "state").iterdir())
    for secret in (TOKEN, raw, VISITOR):
        assert secret.encode() not in kept


def test_an_unexpected_error_ends_nothing_and_is_told_without_its_text(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    def fail(*_: Any) -> None:
        raise RuntimeError("a-raw-value-of-a-visitor")

    monkeypatch.setattr(service, "report_statistics", fail)
    monkeypatch.setattr(service.Worker, "_parts", fail)
    api.seal(bundle("s_first0000"))
    with working(api.url, tmp_path) as worker:
        eventually(lambda: "stats failed: RuntimeError at" in caplog.text)
        eventually(lambda: "cannot analyse s_first0000 (RuntimeError at" in caplog.text)
        assert all(thread.is_alive() for thread in worker._threads)
    assert "a-raw-value" not in caplog.text


def test_a_worker_that_stops_gives_up_what_it_does(api: FakeAdmin, tmp_path: Path) -> None:
    """And leaves it to the next one; ``working`` sees that no file stays behind."""
    slow = bundle("s_slow000000", slow_session())
    api.seal(slow)
    with working(api.url, tmp_path, fast_timeout=60):
        eventually(lambda: api.asked(export(slow.sid)))
        time.sleep(0.5)
    assert not api.uploads and slow.sid in api.pending


def test_a_directory_of_a_worker_that_was_killed_is_removed(tmp_path: Path) -> None:
    alive = WorkDir(tmp_path)
    dead = tmp_path / "nunchi-run-0123456789abcdef"
    (dead / "job-1" / "bundle").mkdir(parents=True)
    (dead / "job-1" / "bundle.tar").write_bytes(b"personal data")
    (tmp_path / "nunchi-run-0123456789abcdef.lock").write_bytes(b"")
    newer = WorkDir(tmp_path)
    assert not dead.exists()
    assert alive.path.exists() and newer.path.exists() and alive.path != newer.path
    newer.close()
    alive.close()
    assert [path.name for path in tmp_path.iterdir()] == ["lock"]


def long_ago(directory: Path) -> None:
    """Nothing in the directory was changed in the last hour."""
    then = time.time() - 3700
    for path in (*directory.rglob("*"), directory):
        os.utime(path, (then, then))


@pytest.mark.parametrize("lock", [True, False])
@pytest.mark.parametrize(
    "name",
    [
        "run-2026-12-01",
        "run-logs",
        "run-tests.sh",
        "run-0123456789abcdef",
        "run-2026120118304512",
        "nunchi-run-0123456789abcde",
        "nunchi-run-0123456789abcdef0",
        "nunchi-run-0123456789ABCDEG",
        "nunchi-run-0123456789abcdef.old",
        "my-nunchi-run-0123456789abcdef",
        "not-a-worker",
    ],
)
def test_what_is_no_workers_stays(tmp_path: Path, name: str, lock: bool) -> None:
    """The directory may be in use for other things (c81-run-r2-1)."""
    theirs = tmp_path / name
    (theirs / "sub").mkdir(parents=True)
    (theirs / "sub" / "results.csv").write_text("1,2,3")
    long_ago(theirs)
    if lock:
        (tmp_path / f"{name}.lock").write_bytes(b"")
    WorkDir(tmp_path).close()
    assert (theirs / "sub" / "results.csv").exists()
    assert (tmp_path / f"{name}.lock").exists() is lock


def test_a_directory_whose_lock_is_gone_may_be_in_use(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Somebody may have tidied up the lock of a worker that lives. What it does not touch for an
    hour is nobody's."""
    caplog.set_level(logging.INFO)
    used = tmp_path / "nunchi-run-0123456789abcdef"
    (used / "job-1").mkdir(parents=True)
    (used / "job-1" / "bundle.tar").write_bytes(b"personal data")
    long_ago(used)
    os.utime(used / "job-1" / "bundle.tar")  # this alone was changed just now
    WorkDir(tmp_path).close()
    assert (used / "job-1" / "bundle.tar").exists() and not caplog.text
    long_ago(used)
    WorkDir(tmp_path).close()
    assert not used.exists()
    assert caplog.text.count("removed ") == 1 and used.name in caplog.text


def test_a_worker_that_lives_shows_it(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """To the next worker, and to whoever tidies up, also when there is nothing to do
    (c81-run-r2-1)."""
    assert service._TOUCH == 600
    monkeypatch.setattr(service, "_TOUCH", 0.0)
    with working(api.url, tmp_path) as worker:
        directory = worker._work.path
        lock = workdir_module._lock_of(directory)
        then = time.time() - 7200
        for path in (directory, lock):
            os.utime(path, (then, then))
        eventually(
            lambda: all(path.stat().st_mtime > time.time() - 60 for path in (directory, lock))
        )


def test_a_worker_whose_directory_is_gone_makes_it_again(tmp_path: Path) -> None:
    base = tmp_path / "work"
    work = WorkDir(base)
    with work.folder() as first:
        assert first.parent == work.path
    work.path.rmdir()
    with work.folder() as second:
        (second / "bundle.tar").write_bytes(b"personal data")
        assert second.parent == work.path and second != first
        if os.name != "nt":
            assert work.path.stat().st_mode & 0o777 == 0o700
    work.touch()
    work.close()
    assert [path.name for path in base.iterdir()] == ["lock"]


@pytest.mark.skipif(os.name == "nt", reason="there, a lock that is held cannot be removed")
def test_a_worker_whose_directory_was_tidied_up_with_all_around_it_goes_on(tmp_path: Path) -> None:
    base = tmp_path / "work"
    work = WorkDir(base)
    workdir_module.shutil.rmtree(base)
    work.touch()
    with work.folder() as folder:
        assert folder.is_dir() and base.stat().st_mode & 0o777 == 0o700
    workdir_module.shutil.rmtree(base)
    base.mkdir(mode=0o755)  # somebody else's, it may be
    base.chmod(0o755)
    with pytest.raises(OSError, match="must be a directory of this user"), work.folder():
        pass
    work.close()


@pytest.mark.parametrize("how", ["closed", "killed", "without a lock"])
def test_a_directory_that_cannot_be_removed_is_left_to_the_next_worker(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    how: str,
) -> None:
    """A file in it is still open, which Windows does not remove (analysis-worker-hostile-2)."""
    rmtree = workdir_module.shutil.rmtree
    monkeypatch.setattr(workdir_module.shutil, "rmtree", lambda *_, **__: None)
    if how == "closed":
        first = WorkDir(tmp_path)
        left = first.path
        (left / "bundle.tar").write_bytes(b"personal data")
        first.close()
        assert "the next worker" in caplog.text
    else:
        left = tmp_path / "nunchi-run-0123456789abcdef"
        left.mkdir()
        (left / "bundle.tar").write_bytes(b"personal data")
        if how == "killed":
            (tmp_path / f"{left.name}.lock").write_bytes(b"")
        long_ago(left)
    WorkDir(tmp_path).close()  # it has no more success
    assert left.exists()
    assert workdir_module._lock_of(left).exists() is (how != "without a lock")
    monkeypatch.setattr(workdir_module.shutil, "rmtree", rmtree)
    caplog.clear()
    caplog.set_level(logging.INFO)
    WorkDir(tmp_path).close()
    assert [path.name for path in tmp_path.iterdir()] == ["lock"]
    assert f"removed {left}" in caplog.text


@pytest.mark.skipif(os.name != "nt", reason="elsewhere, an open file can be removed")
def test_a_file_that_is_open_is_removed_by_the_next_worker(tmp_path: Path) -> None:
    first = WorkDir(tmp_path)
    with (first.path / "bundle.tar").open("wb"):
        first.close()
        assert (first.path / "bundle.tar").exists()
    WorkDir(tmp_path).close()
    assert [path.name for path in tmp_path.iterdir()] == ["lock"]


class FullDisk(io.BytesIO):
    """A file that takes nothing."""

    def __init__(self, at_the_end: bool) -> None:
        super().__init__()
        self._at_the_end = at_the_end

    def write(self, data: Any) -> int:
        if not self._at_the_end:
            raise OSError(errno.ENOSPC, "No space left on device", "job-1/bundle.tar")
        return len(data)

    def close(self) -> None:
        if not self.closed and self._at_the_end:  # a buffer that Python 3.14 could not empty
            super().close()
            raise OSError(errno.ENOSPC, "No space left on device", "job-1/bundle.tar")
        super().close()


@pytest.mark.parametrize("where", ["write", "close", "child"])
@pytest.mark.parametrize("what", ["visit", "contribution"])
def test_a_full_disk_is_no_outage_of_the_server(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    where: str,
    what: str,
) -> None:
    """Nobody blames the server, or the bundle (analysis-worker-hostile-3, -contract-4)."""
    monkeypatch.setattr(service, "_DISK_WAIT", 0.2)
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    full, opened, analyse = [True, True], Path.open, Sandbox.analyse

    def open_one(path: Path, *arguments: Any, **options: Any) -> Any:
        if full and where != "child" and path.name == "bundle.tar":
            full.pop()
            return FullDisk(where == "close")
        return opened(path, *arguments, **options)

    def analyse_one(box: Sandbox, *arguments: Any, **options: Any) -> Any:
        if full and where == "child":
            full.pop()
            raise Failed("disk", transient=True)
        return analyse(box, *arguments, **options)

    monkeypatch.setattr(Path, "open", open_one)
    monkeypatch.setattr(Sandbox, "analyse", analyse_one)
    blamed: list[str] = []
    item = bundle("s_first0000")
    with working(api.url, tmp_path) as worker:
        for owner, name in (
            (worker._gate, "failed"),
            (worker._exports, "failed"),
            (worker._backlog, "interrupted"),
            (worker._backlog, "park"),
            (worker._dataset, "unmeasured"),
        ):
            monkeypatch.setattr(owner, name, lambda *_, name=name, **__: blamed.append(name))
        eventually(lambda: worker._dataset.ready.is_set())
        api.seal(item, contributes=what == "contribution", pending=what == "visit")
        if what == "visit":
            eventually(lambda: api.uploaded(item.sid))
            eventually(lambda: not worker._backlog._cramped)  # the job ends a little later
        else:
            eventually(lambda: worker._dataset.rows())
        assert not full and not blamed
    assert len(api.asked(export(item.sid))) == 3
    said = [r.message for r in caplog.records if r.levelname in ("WARNING", "ERROR")]
    assert len(said) == 1 and str(tmp_path / "work") in said[0]
    assert "job-1" not in caplog.text and "not available" not in caplog.text


@pytest.mark.parametrize("what", ["visit", "contribution"])
def test_a_bundle_that_does_not_fit_is_left_alone(
    api: FakeAdmin,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    what: str,
) -> None:
    """Whoever sends it must not fill the disk for ever (c81-run-r2-2)."""
    monkeypatch.setattr(service, "_DISK_WAIT", 0.2)
    monkeypatch.setattr(dataset_module, "_GRACE", 0.0)
    analyse, item = Sandbox.analyse, bundle("s_huge000000")

    def analyse_one(box: Sandbox, *arguments: Any, **options: Any) -> Any:
        if options["session_id"] == item.sid:
            raise Failed("disk", transient=True)
        return analyse(box, *arguments, **options)

    monkeypatch.setattr(Sandbox, "analyse", analyse_one)
    with working(api.url, tmp_path, again=0.2, wait=0) as worker:
        eventually(lambda: worker._dataset.ready.is_set())
        api.seal(item, contributes=what == "contribution", pending=what == "visit")
        word = "analyse" if what == "visit" else "measure"
        eventually(lambda: re.search(f"cannot {word} {item.sid}.*no room", caplog.text))
        listed_again(api)
        api.seal(bundle("s_other0000"))
        eventually(lambda: api.uploaded("s_other0000"))
    assert len(api.asked(export(item.sid))) == 3


def test_a_bundle_that_never_fits_is_left_alone_longer_and_longer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])
    backlog, delays = Backlog(), []

    def take(item: Pending) -> None:
        assert backlog.offer(item) or len(backlog)
        assert backlog.take(Lane.FAST, 0) or backlog.take(Lane.SLOW, 0)

    for _ in range(2):
        take(waits("s_1"))
        assert not backlog.no_room(waits("s_1"), 10)
        now[0] += 11
    for number in range(3):
        take(waits("s_1", f"i{number}"))
        assert backlog.no_room(waits("s_1", f"i{number}"), 10)
        delays.append(backlog.park(waits("s_1", f"i{number}"), PARK_SHORT))
    assert delays == [600, 1200, 2400]
    take(waits("s_1", "i9"))
    backlog.done(waits("s_1", "i9"))  # in a row
    take(waits("s_1", "i10"))
    assert not backlog.no_room(waits("s_1", "i10"), 10)


# ── What waits ──────────────────────────────────────────────────────────────────────────────────


def waits(sid: str, inputs: str = "i1", sealed_at: str = "2026-12-10T09:00:00.000Z") -> Pending:
    return Pending(sid=sid, manifest="m", inputs=inputs, sealed_at=sealed_at)


def test_a_session_is_analysed_once_at_a_time() -> None:
    backlog = Backlog()
    assert backlog.offer(waits("s_1"))
    backlog.offer(waits("s_1"))
    assert len(backlog) == 1
    taken = backlog.take(Lane.FAST, 0)
    assert taken == waits("s_1")
    assert not backlog.offer(waits("s_1"))  # the list names it until the upload
    assert backlog.offer(waits("s_1", "i2"))  # more evidence came meanwhile
    assert backlog.take(Lane.FAST, 0) is None
    backlog.done(waits("s_1"), "i1")
    assert backlog.take(Lane.FAST, 0) == waits("s_1", "i2")
    backlog.offer(waits("s_1", "i3"))
    backlog.done(waits("s_1", "i2"), "i3")  # the export had it already
    assert len(backlog) == 0


def test_a_parked_session_waits_for_its_time_or_for_evidence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])
    backlog = Backlog()
    delays = []
    for _ in range(3):
        assert backlog.offer(waits("s_1"))
        assert backlog.take(Lane.FAST, 0) or backlog.take(Lane.SLOW, 0)
        delays.append(backlog.park(waits("s_1"), PARK_SHORT))
        now[0] += delays[-1] - 1
        assert not backlog.offer(waits("s_1"))
        now[0] += 2
    assert delays == [600, 1200, 2400]
    backlog.offer(waits("s_1"))
    assert backlog.take(Lane.FAST, 0) is None and backlog.take(Lane.SLOW, 0)
    backlog.park(waits("s_1"), PARK_SHORT)
    assert backlog.offer(waits("s_1", "i2"))  # new evidence, but it stays in the slow lane
    assert backlog.take(Lane.FAST, 0) is None and backlog.take(Lane.SLOW, 0)


def test_a_strike_counts_a_quarter_when_every_export_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])

    def strikes(up: bool, ago: float) -> int:
        backlog, count = Backlog(), 0
        while True:
            count, now[0] = count + 1, now[0] + 10
            assert backlog.offer(waits("s_1")) or len(backlog)
            assert backlog.take(Lane.FAST, 0)
            if backlog.interrupted(waits("s_1"), up=up, exported=now[0] - ago):
                return count

    assert strikes(up=True, ago=99) == 3
    assert strikes(up=False, ago=5) == 4  # another was exported after each time but the first
    assert strikes(up=False, ago=99) == 12


def test_an_early_bundle_waits_for_its_payload(monkeypatch: pytest.MonkeyPatch) -> None:
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])
    backlog = Backlog()
    backlog.offer(waits("s_1"))
    assert backlog.take(Lane.FAST, 0) and not backlog.has_waited(waits("s_1"))
    backlog.wait_for_payload(waits("s_1"), 900)
    assert not backlog.offer(waits("s_1"))  # the list goes on naming it
    now[0] += 899
    assert not backlog.offer(waits("s_1")) and backlog.take(Lane.FAST, 0) is None
    now[0] += 2
    assert backlog.offer(waits("s_1"))
    assert backlog.take(Lane.FAST, 0) and backlog.has_waited(waits("s_1"))
    backlog.wait_for_payload(waits("s_1"), 900)
    assert backlog.offer(waits("s_1", "i2"))  # the payload
    assert backlog.take(Lane.FAST, 0) == waits("s_1", "i2")
    assert not backlog.has_waited(waits("s_1", "i2"))


def test_what_goes_first(monkeypatch: pytest.MonkeyPatch) -> None:
    """New evidence of a session that was seen, then new sessions, then those whose time is over;
    among each other, those that were sealed last."""
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])
    backlog = Backlog()
    seen = [waits(f"s_{n}", sealed_at=f"2026-12-10T09:00:0{n}.000Z") for n in range(4)]
    for item in seen:
        backlog.offer(item)
        assert backlog.take(Lane.FAST, 0)
        backlog.wait_for_payload(item, 900)
    now[0] += 901
    for item in seen[:2]:
        assert backlog.offer(item)
    for n in (5, 4):
        backlog.offer(waits(f"s_{n}", sealed_at=f"2026-12-10T09:00:0{n}.000Z"))
    for item in seen[2:]:
        backlog.offer(waits(item.sid, "i2", item.sealed_at))
    taken = [backlog.take(Lane.FAST, 0).sid for _ in range(6)]
    assert taken == ["s_3", "s_2", "s_5", "s_4", "s_1", "s_0"]


def test_what_is_remembered_is_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(backlog_module, "_REMEMBERED_MAX", 3)
    backlog = Backlog()
    for number in range(10):
        for what, leave in (
            ("1early", lambda i: backlog.wait_for_payload(i, 900)),
            ("2bad", lambda i: backlog.park(i, 900)),
            ("3gone", lambda i: backlog.interrupted(i, up=True, exported=0.0)),
        ):
            item = waits(f"s_{number}{what}", sealed_at=f"2026-12-10T09:00:0{number}.{what}Z")
            assert backlog.offer(item) and backlog.take(Lane.FAST, 0) == item
            leave(item)
    assert max(len(x) for x in (backlog._resting, backlog._slow, backlog._strikes)) == 3
    assert not backlog._running


def test_who_is_forgotten_does_not_come_back_at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """Or a list of more sessions than are remembered would cost an export for each, over and
    over again."""
    monkeypatch.setattr(backlog_module, "_REMEMBERED_MAX", 3)
    now = [1000.0]
    monkeypatch.setattr(backlog_module.time, "monotonic", lambda: now[0])
    backlog = Backlog()
    listed = [waits(f"s_{n}", sealed_at=f"2026-12-10T09:00:0{n}.000Z") for n in range(6)]
    for item in listed:
        assert backlog.offer(item) and backlog.take(Lane.FAST, 0)
        backlog.wait_for_payload(item, 900)
    assert not any(backlog.offer(item) for item in listed)
    newer = waits("s_7", sealed_at="2026-12-10T09:00:07.000Z")
    payload = waits("s_5", "i2", "2026-12-10T09:00:08.000Z")
    late = waits("s_0", "i2", "2026-12-10T09:00:09.000Z")  # of one that was forgotten
    for item in (newer, payload, late):
        assert backlog.offer(item) and backlog.take(Lane.FAST, 0)
        backlog.done(item)
    now[0] += 901
    assert all(backlog.offer(item) for item in listed)


def test_the_backlog_is_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(backlog_module, "_WAITING_MAX", 3)
    backlog = Backlog()
    for number in range(5):
        backlog.offer(waits(f"s_{number}", sealed_at=f"2026-12-10T09:00:0{number}.000Z"))
    taken = [backlog.take(Lane.FAST, 0) for _ in range(4)]
    assert [item.sid if item else None for item in taken] == ["s_4", "s_3", "s_2", None]


def test_who_waits_for_work_is_woken() -> None:
    backlog = Backlog()
    threading.Timer(0.1, backlog.offer, [waits("s_1")]).start()
    started = time.monotonic()
    assert backlog.take(Lane.FAST, 300) and time.monotonic() - started < 100
    threading.Timer(0.1, backlog.close).start()
    assert backlog.take(Lane.FAST, 300) is None and time.monotonic() - started < 200


def test_the_fake_server_seals_what_the_real_one_does() -> None:
    """The bundles of these tests are as the capture server writes them."""
    manifest = manifest_of("s_0123456789", session_files())
    assert schema_problems(manifest, "evidence-bundle") == []
    assert tar_of([("a", b"b")]) == tar_of([("a", b"b")])


# ── What the review of the gate found (f39c7d97) ────────────────────────────────────────────────


def test_a_retry_after_stands_when_the_asking_fails(gate: tuple[_Gate, list[float]]) -> None:
    gate, now = gate
    gate.failed(Unavailable("no answer"))
    now[0] += 0.5
    count = gate.to_ask()
    assert count is not None
    gate.failed(Unavailable("503", retry_after=60.0))  # to a request of before the asking
    gate.asked(count, Unavailable("no answer"))
    assert pause(gate, now) >= 60


def test_a_request_that_broke_off_has_the_server_asked_at_once(
    gate: tuple[_Gate, list[float]], caplog: pytest.LogCaptureFixture
) -> None:
    gate, now = gate
    before = gate.count
    gate.check()
    assert not gate.open and gate.to_ask() is not None
    gate.worked(before)  # what was asked before says nothing
    gate.asked(gate.to_ask(), Unavailable("no answer"))  # the server is gone
    assert "is not available" in caplog.text
    assert pause(gate, now) == 0.5  # doubles from there as after any failure
    gate.asked(gate.to_ask(), None)
    assert gate.open
    gate.check()
    gate.asked(gate.to_ask(), None)  # it was the bundle's trouble
    assert gate.open and caplog.text.count("is not available") == 1


def test_a_session_put_back_keeps_its_place() -> None:
    """A visitor's new evidence that a job took when the gate closed goes first again."""
    backlog = Backlog()
    visitor = "s_visitor"
    backlog.offer(Pending(visitor, "m1", "early", "2026-12-10T09:00:00.000001Z"))
    item = backlog.take(Lane.FAST, 0)
    assert item is not None
    backlog.wait_for_payload(item, 900)
    for number in range(2, 5):  # sessions without a payload, sealed later
        backlog.offer(Pending(f"s_flood{number}", "m1", "x", f"2026-12-10T09:00:00.00000{number}Z"))
    backlog.offer(Pending(visitor, "m2", "payload", "2026-12-10T09:00:00.000001Z"))
    first = backlog.take(Lane.FAST, 0)
    assert first is not None and first.sid == visitor
    backlog.later(first, 0.0)  # the gate closed meanwhile
    order = []
    while (taken := backlog.take(Lane.FAST, 0)) is not None:
        order.append(taken.sid)
    assert order == [visitor, "s_flood4", "s_flood3", "s_flood2"]


def test_an_upload_waits_for_the_server_that_went_away_meanwhile(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Instead of a strike for a bundle that met a working server."""
    analysing, go_on = threading.Event(), threading.Event()
    analyse = Sandbox.analyse

    def slow_analyse(box: Sandbox, *arguments: Any, **options: Any) -> Any:
        analysing.set()
        go_on.wait(30)
        return analyse(box, *arguments, **options)

    monkeypatch.setattr(Sandbox, "analyse", slow_analyse)
    monkeypatch.setattr(service, "_FEED_WAIT", 0.1)  # for uniqueness, which the feed may not give
    innocent = bundle("s_innocent0")
    with working(api.url, tmp_path) as worker:
        api.seal(innocent)
        eventually(analysing.is_set)
        api.down = problem(0, "")
        eventually(lambda: not worker._gate.open, 10)
        go_on.set()
        time.sleep(1.5)
        assert not api.asked(put(innocent.sid))
        api.down = None
        eventually(lambda: api.uploaded(innocent.sid), 20)
        assert innocent.sid not in worker._backlog._strikes
    assert len(api.asked(export(innocent.sid))) == 1


def test_a_bundle_that_broke_off_costs_the_next_one_nothing(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The server fell over with a bundle in the middle of it: the next is not taken to it."""
    poison, visitor = bundle("s_poison000"), bundle("s_visitor01")
    handle = FakeAdmin._handle

    def handle_and_fall(self: FakeAdmin, request: Any) -> None:
        handle(self, request)
        if request.command == "GET" and request.path.startswith(f"/admin/v1/bundles/{poison.sid}"):
            with self.lock:
                self.down = problem(0, "")

    monkeypatch.setattr(FakeAdmin, "_handle", handle_and_fall)
    names = {"Nunchi_Manifest": poison.manifest, "Nunchi_Analysis_Inputs": poison.inputs}
    api.answer(export(poison.sid), 200, poison.tar[:1000], Cut="1", **names)
    with working(api.url, tmp_path, again=600, wait=60) as worker:
        api.seal(visitor)
        api.seal(poison)  # sealed last: taken first
        eventually(lambda: api.asked(export(poison.sid)))
        eventually(lambda: not worker._gate.open, 10)
        time.sleep(0.3)
        assert visitor.sid not in worker._backlog._strikes
        api.down = None
        eventually(lambda: api.uploaded(visitor.sid), 20)
        assert visitor.sid not in worker._backlog._strikes


@pytest.mark.parametrize("contributes", [False, True])
def test_a_worker_that_stops_holds_nothing_against_the_bundle_it_exports(
    api: FakeAdmin, tmp_path: Path, contributes: bool
) -> None:
    """It is the worker that breaks the export off, not the server."""
    held = bundle("s_held000000")
    api.holds[export(held.sid)] = threading.Event()
    api.seal(held, contributes=contributes, pending=not contributes)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: api.asked(export(held.sid)))
        time.sleep(0.2)
    api.holds[export(held.sid)].set()
    assert held.sid not in worker._backlog._strikes
    due = worker._dataset._due.get(held.sid)
    assert due is None or due.strikes == 0
