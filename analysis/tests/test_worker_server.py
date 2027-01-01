"""The worker and the real capture server, end to end. Skipped where no Go can build the server."""

from __future__ import annotations

import io
import os
import tempfile
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from worker_support import (
    CaptureServer,
    Visitor,
    build_server,
    eventually,
    schema_problems,
    working,
)

from nunchi_analysis.worker.client import AdminClient, Server, TooLarge


@pytest.fixture(scope="module")
def program(tmp_path_factory: pytest.TempPathFactory) -> Path:
    built = build_server(tmp_path_factory.mktemp("server"))
    if built is None:
        pytest.skip("no Go of the server's version")
    return built


@pytest.fixture
def data(tmp_path: Path) -> Iterator[Path]:
    """The server's data directory, in memory where that is easy: the server waits for the disk
    with every write, and turns a visitor away who keeps it waiting for long."""
    memory = Path("/dev/shm")
    if not os.access(memory, os.W_OK):
        yield tmp_path / "data"
        return
    with tempfile.TemporaryDirectory(dir=memory) as folder:
        yield Path(folder)


@pytest.fixture
def server(program: Path, data: Path) -> Iterator[CaptureServer]:
    with CaptureServer(program, data) as running:
        yield running


def arrive(server: CaptureServer, contribute: bool = False, **hardware: Any) -> Visitor:
    visitor = Visitor(server)
    visitor.open()
    visitor.collect(**hardware)
    if contribute:
        visitor.contribute(True)
    return visitor


def analysed(visitor: Visitor) -> dict[str, Any]:
    """The visitor's report, once it has the analysis of all there is of the visit."""
    report = eventually(
        lambda: (r := visitor.report())["analysis"] == "current" and r, 30, every=0.4
    )
    assert report["verdicts"] and report["adapters"]
    return report


def test_the_report_gets_its_verdicts_adapters_and_uniqueness(
    server: CaptureServer, tmp_path: Path
) -> None:
    """From a visitor whom nobody can be compared with, over eleven who contribute, to one who is
    compared with them, and one who comes after two of them left."""
    with working(server.admin_url, tmp_path, state_dir=tmp_path / "state") as worker:
        first = Visitor(server)
        first.open()
        time.sleep(1.5)  # the server has sealed a bundle by now, without a payload
        assert first.report()["verdicts"] is None and first.report()["analysis"] == "none"
        first.collect()
        assert first.report()["browser"] is not None
        report = analysed(first)
        assert schema_problems(report, "visitor-report") == []
        assert report["algorithms"]["verdicts"] == "verdicts-v2"
        assert report["verdicts"]["bot"]["outcome"] == "not-detected"
        values = {adapter["id"]: adapter["value"] for adapter in report["adapters"]}
        assert values["fingerprintjs-v1"] and values["thumbmarkjs-v1"] and values["clientjs-v1"]
        assert report["uniqueness"] is None

        contributors = [arrive(server, True, hardwareConcurrency=n % 4 + 1) for n in range(11)]
        eventually(lambda: len(worker._dataset.rows()) == 11, 60)
        report = analysed(arrive(server, hardwareConcurrency=1))
        assert schema_problems(report, "visitor-report") == []
        found = report["uniqueness"]
        assert (found["sampleSize"], found["matches"], found["oneIn"]) == (11, 3, 3)
        assert found["os"] == "linux" and found["rarestSignals"][0]["signal"] == "env.hardware"
        # A contributor is not among those it is compared with.
        contributors[0].collect(hardwareConcurrency=1)
        assert analysed(contributors[0])["uniqueness"]["sampleSize"] == 10

        contributors[0].contribute(False)
        contributors[1].delete()
        eventually(lambda: len(worker._dataset) == 9)
        assert analysed(arrive(server))["uniqueness"] is None
        assert eventually(lambda: server.admin("/admin/v1/analysis/pending")[1]["items"] == [])

        for fingerprint in ("browserFP", "deviceFP", "networkFP"):
            status, stats = server.admin(f"/v1/stats?fingerprint={fingerprint}")
            assert status == 200 and stats["fingerprint"]["id"] == fingerprint
    status, anomalies = server.admin("/v1/anomalies")
    assert status == 200 and schema_problems(anomalies, "report-stats", "anomalyPage") == []
    assert not [text for text in server.log if '"ERROR"' in text]


def test_the_server_sends_no_bundle_that_is_too_large(server: CaptureServer) -> None:
    """The worker says how much it takes (analysis-worker-hostile-1, analysis-worker-flow-1)."""
    sid = arrive(server).sid
    client = AdminClient(Server.at(server.admin_url))
    to = io.BytesIO()
    with pytest.raises(TooLarge):
        client.export(sid, to, limit=70_000)
    assert not to.getvalue()  # a first piece of 64 KiB would have been written
    client.export(sid, to, limit=64 * 1024 * 1024)
    assert len(to.getvalue()) > 100_000


def test_a_worker_follows_a_server_that_restarts(program: Path, data: Path, tmp_path: Path) -> None:
    """With in-memory state: what the first server knew, the second one does not."""
    state = {"state_dir": tmp_path / "state"}
    with (
        CaptureServer(program, data) as server,
        working(server.admin_url, tmp_path, **state) as worker,
    ):
        analysed(arrive(server, True))
        eventually(lambda: len(worker._dataset.rows()) == 1)
        server.process.kill()
        server.process.wait(30)
        port = str(server.admin_port)
        with CaptureServer(program, data, "-admin-listen", f"127.0.0.1:{port}") as again:
            assert again.admin_port == server.admin_port
            eventually(lambda: len(worker._dataset) == 0, 30)
            analysed(arrive(again, True))
            eventually(lambda: len(worker._dataset.rows()) == 1)


def test_a_server_that_wants_a_token_gets_it(
    program: Path, data: Path, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    token = "correct-horse-battery-staple-0123456789"
    file = tmp_path / "token"
    file.write_text(token)
    with CaptureServer(program, data, "-admin-token-file", str(file)) as server:
        with working(server.admin_url, tmp_path, token=token):
            analysed(arrive(server))
        with working(server.admin_url, tmp_path):
            eventually(lambda: "check the token" in caplog.text)


CLICKHOUSE = os.environ.get("NUNCHI_TEST_CLICKHOUSE_URL")
POSTGRES = os.environ.get("NUNCHI_TEST_POSTGRES_URL")


@pytest.mark.skipif(
    not (CLICKHOUSE and POSTGRES), reason="the databases are named by NUNCHI_TEST_*_URL"
)
def test_the_databases_hold_the_contributors_and_lose_who_leaves(
    server: CaptureServer, tmp_path: Path
) -> None:
    """With the real server: the values of the contributors in ClickHouse, their sessions in
    PostgreSQL, and neither after a withdrawal or a deletion."""
    from nunchi_analysis.worker.mirror import ClickHouse, Postgres

    assert CLICKHOUSE is not None and POSTGRES is not None
    clickhouse, postgres = ClickHouse(CLICKHOUSE), Postgres(POSTGRES)
    for store in (clickhouse, postgres):
        store.prepare()
    databases = {"clickhouse": CLICKHOUSE, "postgres": POSTGRES}
    with working(server.admin_url, tmp_path, state_dir=tmp_path / "state", databases=databases):
        stay = arrive(server, True, hardwareConcurrency=6)
        leave = arrive(server, True, hardwareConcurrency=3)
        gone = arrive(server, True, hardwareConcurrency=5)
        arrive(server)  # who does not contribute is in neither
        sids = {stay.sid, leave.sid, gone.sid}
        eventually(lambda: clickhouse.sids() == sids and postgres.sids() == sids, 60, every=0.5)
        text = clickhouse._query(
            "SELECT value FROM nunchi_signals WHERE sid = {sid:String} AND signal = 'env.hardware' "
            "FORMAT TabSeparatedRaw",
            param_sid=stay.sid,
        )
        assert '"hardwareConcurrency":6' in text
        leave.contribute(False)
        gone.delete()
        eventually(
            lambda: clickhouse.sids() == {stay.sid} and postgres.sids() == {stay.sid}, 60, every=0.5
        )
    clickhouse.clear()
    postgres.clear()
    postgres.close()
