"""The worker at work on a fake admin API: every answer the real one may give, and worse."""

from __future__ import annotations

import io
import json
import logging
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
    schema_problems,
    session_files,
    tar_of,
    working,
)

from nunchi_analysis.worker import backlog as backlog_module
from nunchi_analysis.worker import service
from nunchi_analysis.worker.backlog import PARK_SHORT, Backlog, Lane
from nunchi_analysis.worker.client import Pending
from nunchi_analysis.worker.workdir import WorkDir

PENDING = "GET /admin/v1/analysis/pending"
FEED = "GET /admin/v1/bundles"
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
        started = time.monotonic()
        api.seal(bundle("s_second000"))
        eventually(lambda: api.uploaded("s_second000"))
        assert time.monotonic() - started < 3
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
    with working(api.url, tmp_path, patience=2.0):
        eventually(lambda: api.asked(export(item.sid)))
        seen = time.monotonic()
        eventually(lambda: api.uploaded(item.sid))
        assert time.monotonic() - seen > 1.5
    assert len(api.asked(export(item.sid))) == 2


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
        api.seal(new)
        time.sleep(0.5)  # so that the list has named it
        assert phase == "waiting" or not api.uploads
        hold.set()
        came = time.monotonic()
        eventually(lambda: api.uploaded(new.sid))
        assert time.monotonic() - came < 3
        time.sleep(0.5)
    assert [upload.based_on for upload in api.uploads] == [new.manifest]
    assert not api.pending
    if phase == "uploaded":  # the upload for the old one was refused
        assert len(api.asked(put(old.sid))) == 2


@pytest.mark.parametrize("remembered", [50_000, 300])
def test_a_flood_of_visits_without_a_payload_holds_up_nobody(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, remembered: int
) -> None:
    """Each costs an export, and here they come faster than they can be exported. Also when there
    are more of them than the worker remembers."""
    api.pause = 0.08
    monkeypatch.setattr(backlog_module, "_REMEMBERED_MAX", remembered)
    monkeypatch.setattr(backlog_module, "_WAITING_MAX", remembered)
    files = {"network/dns.jsonl": b""}
    flood = [bundle(f"s_flood{number:06}", files, segments=[]) for number in range(1500)]
    visits = [f"s_visit{number:06}" for number in range(3)]
    waits: list[float] = []

    enough = threading.Event()

    def pour() -> None:
        for item in flood:
            api.seal(item)
            if enough.wait(0.01):
                break

    with working(api.url, tmp_path) as worker:
        pouring = threading.Thread(target=pour)
        pouring.start()
        for sid in visits:
            time.sleep(0.5)
            api.seal(early(sid))
            time.sleep(0.5)
            api.seal(bundle(sid))
            sealed = time.monotonic()
            eventually(lambda sid=sid: api.uploaded(sid))
            waits.append(time.monotonic() - sealed)
        assert pouring.is_alive(), "the flood was over too soon"
        if remembered > len(flood):
            assert len(worker._backlog) > 50  # it came faster than it was looked at
        eventually(lambda: api.seals > 500, 60)
        enough.set()
        pouring.join()
        assert len(worker._backlog._resting) <= remembered
        api.pause = 0.0
        eventually(lambda: len(worker._backlog) == 0)
    assert max(waits) < 3, waits
    assert {upload.sid for upload in api.uploads} == set(visits)
    assert all(len(api.asked(export(item.sid))) <= 1 for item in flood)  # one look at each


def test_a_bundle_that_changes_is_exported_again(api: FakeAdmin, tmp_path: Path) -> None:
    item = bundle("s_first0000")
    api.seal(item)
    api.answer(put(item.sid), 409, b'{"code":"bundle-changed"}')
    with working(api.url, tmp_path):
        eventually(lambda: api.uploaded(item.sid))
    _, again = api.times[export(item.sid)]
    assert again - api.times[put(item.sid)][0] < 1  # at once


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
    assert len(api.asked(put("s_restless0"))) < 12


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
    with working(api.url, tmp_path, again=0.2):
        eventually(lambda: api.asked(put(item.sid)))
        api.seal(bundle("s_other0000"))
        eventually(lambda: api.uploaded("s_other0000"))
        time.sleep(1.5)  # the list names it again and again
    assert len(api.asked(put(item.sid))) == 1
    assert len(api.asked(PENDING)) > 3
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
    api.answer(request, status, Retry_After="2")
    with working(api.url, tmp_path):
        eventually(lambda: api.uploaded(item.sid))
    refused, again = api.times[request][:2]
    assert again - refused >= 2
    # What was under way when it said so may come in the meantime, and a long poll start.
    came = [t for times in api.times.values() for t in times if refused + 0.2 < t < refused + 1.9]
    assert len(came) <= 1


def test_a_server_that_goes_away_is_waited_for(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    api.seal(bundle("s_first0000"))
    for request in (PENDING, FEED):
        for _ in range(4):
            api.answer(request, 0)
    with working(api.url, tmp_path):
        eventually(lambda: api.uploaded("s_first0000"), 30)
    assert 1 <= caplog.text.count("is not available") <= 2  # not once per try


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
    monkeypatch.setattr(service, "PARK_SHORT", 1.0)
    item = bundle("s_first0000")
    api.seal(item)
    api.answer(put(item.sid), 500)
    with working(api.url, tmp_path, again=0.2):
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
        time.sleep(1.5)
    assert len(api.requests) <= 3
    assert TOKEN not in caplog.text


def test_a_bundle_that_takes_the_server_down_does_so_three_times_at_most(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    poison = bundle("s_poison0000")
    for _ in range(100):
        api.answer(export(poison.sid), 0)
    api.seal(poison)
    with working(api.url, tmp_path, again=0.2):
        eventually(lambda: "the server fails with it" in caplog.text, 40)
        api.seal(bundle("s_other0000"))
        eventually(lambda: api.uploaded("s_other0000"), 30)
    assert len(api.asked(export(poison.sid))) <= 3


# ── Hostile bundles ─────────────────────────────────────────────────────────────────────────────


def slow_session() -> dict[str, bytes]:
    """A session that takes seconds to analyse."""
    many = [signal("css.supports", {"a": [[]] * 600_000})]
    return session_files([*chrome_windows_session(), *many])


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
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """The fast lane gives it up, and the slow lane takes its time with it."""
    slow = bundle("s_slow000000", slow_session())
    api.seal(slow)
    with working(api.url, tmp_path, fast_timeout=0.4, timeout=60):
        eventually(lambda: len(api.asked(export(slow.sid))) == 2)
        for number in range(3):
            started = time.monotonic()
            api.seal(bundle(f"s_quick00000{number}"))
            eventually(lambda n=number: api.uploaded(f"s_quick00000{n}"))
            assert time.monotonic() - started < 3
        assert not api.uploaded(slow.sid)
        eventually(lambda: api.uploaded(slow.sid), 60)
    assert "cannot analyse" not in caplog.text


def test_a_bundle_that_takes_too_long_is_given_up(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    slow = bundle("s_slow000000", slow_session())
    api.seal(slow)
    with working(api.url, tmp_path, fast_timeout=0.2, timeout=0.4, again=0.2):
        eventually(lambda: "cannot analyse s_slow000000 (timeout)" in caplog.text)
        time.sleep(1.5)
        api.seal(bundle("s_other0000"))
        eventually(lambda: api.uploaded("s_other0000"))
    assert len(api.asked(export(slow.sid))) == 2  # once per lane


def test_a_large_bundle_goes_to_the_slow_lane_and_a_larger_one_nowhere(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    for name, size in (("s_large00000", 300_000), ("s_larger0000", 900_000)):
        api.seal(bundle(name, {**session_files(), "network/syn.pcapng": b"x" * size}))
    with working(api.url, tmp_path, fast_bundle=200_000, max_bundle=600_000):
        eventually(lambda: api.uploaded("s_large00000"))
        eventually(lambda: "cannot analyse s_larger0000 (too large)" in caplog.text)
    assert len(api.asked(export("s_large00000"))) == 2
    assert not api.uploaded("s_larger0000")


def test_the_session_sealed_last_comes_first(api: FakeAdmin, tmp_path: Path) -> None:
    """In an overload, those are late for whom nobody waits any more."""
    for number in range(30):
        api.seal(bundle(f"s_{number:08}"))
    with working(api.url, tmp_path):
        eventually(lambda: len(api.uploads) >= 10)
    first = [int(upload.sid[2:]) for upload in api.uploads[:10]]
    assert sum(number >= 18 for number in first) >= 9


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
        assert len(worker._dataset) == 6
    assert api.uploaded("s_visitor00")[0].document("index/uniqueness.json") is None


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
        time.sleep(2.5)
        assert len(api.stats) == 3
        # One that leaves before its time leaves the statistics, too.
        api.contribute("s_in00000000", False)
        eventually(lambda: len(api.stats) == 6)
        api.contribute("s_today00000", False)  # it is in none of them
        time.sleep(2.5)
        assert len(api.stats) == 6
    for document in api.stats:
        assert schema_problems(document, "report-stats") == []
        assert document["window"]["to"] == YESTERDAY and document["minCount"] == 10
    assert {d["fingerprint"]["id"] for d in api.stats[:3]} == {"browserFP", "deviceFP", "networkFP"}
    sizes = [[c["sampleSize"] for c in d["cohorts"]] for d in api.stats]
    assert sizes == [[12]] * 3 + [[11]] * 3


def test_the_statistics_wait_for_the_index(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("nunchi_analysis.worker.dataset._GRACE", 2.0)
    api.seal(bundle("s_in00000000", **at(2)), contributes=True, pending=False)
    with working(api.url, tmp_path) as worker:
        eventually(lambda: worker._dataset.ready.is_set())
        time.sleep(1.5)
        assert not api.stats
        eventually(lambda: len(api.stats) == 3)
        assert len(worker._dataset.rows()) == 1


def test_statistics_that_are_refused_are_not_repeated(
    api: FakeAdmin, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(service, "_STATS_PAUSE", 0.0)
    for _ in range(100):
        api.answer("PUT /admin/v1/stats", 400, b'{"code":"bad-stats"}')
    with working(api.url, tmp_path):
        eventually(lambda: api.asked("PUT /admin/v1/stats"))
        time.sleep(2.5)
    assert len(api.asked("PUT /admin/v1/stats")) == 1


# ── Logs, files and the end ─────────────────────────────────────────────────────────────────────


def test_the_logs_hold_no_secret(
    api: FakeAdmin, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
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
        stopped = time.monotonic()
    assert time.monotonic() - stopped < 8
    assert not api.uploads and slow.sid in api.pending


def test_a_directory_of_a_worker_that_was_killed_is_removed(tmp_path: Path) -> None:
    alive = WorkDir(tmp_path)
    dead = tmp_path / "run-0123456789abcdef"
    (dead / "job-1" / "bundle").mkdir(parents=True)
    (dead / "job-1" / "bundle.tar").write_bytes(b"personal data")
    (tmp_path / "run-0123456789abcdef.lock").write_bytes(b"")
    other = tmp_path / "not-a-worker"
    other.mkdir()
    newer = WorkDir(tmp_path)
    assert not dead.exists() and other.exists()
    assert alive.path.exists() and newer.path.exists() and alive.path != newer.path
    newer.close()
    alive.close()
    assert [path.name for path in tmp_path.iterdir()] in (
        ["lock", "not-a-worker"],
        ["not-a-worker", "lock"],
    )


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
            ("3gone", lambda i: backlog.interrupted(i, strike=True)),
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
    assert backlog.take(Lane.FAST, 30) and time.monotonic() - started < 5
    threading.Timer(0.1, backlog.close).start()
    assert backlog.take(Lane.FAST, 30) is None and time.monotonic() - started < 5


def test_the_fake_server_seals_what_the_real_one_does() -> None:
    """The bundles of these tests are as the capture server writes them."""
    manifest = manifest_of("s_0123456789", session_files())
    assert schema_problems(manifest, "evidence-bundle") == []
    assert tar_of([("a", b"b")]) == tar_of([("a", b"b")])
