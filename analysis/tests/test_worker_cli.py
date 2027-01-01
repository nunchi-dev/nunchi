"""The worker's command line, and the process it starts."""

from __future__ import annotations

import os
import re
import signal
import subprocess
import sys
import threading
from pathlib import Path

import pytest
from worker_support import FakeAdmin, bundle, eventually

from nunchi_analysis.worker import cli, workdir
from nunchi_analysis.worker.client import ConfigError
from nunchi_analysis.worker.service import FAST_TIMEOUT, MIB, Settings
from nunchi_analysis.worker.workdir import WorkDir

TOKEN = "correct-horse-battery-staple-0123456789"
URL = "http://127.0.0.1:9"


@pytest.fixture(autouse=True)
def _environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (cli.TOKEN_ENV, cli.URL_ENV):
        monkeypatch.delenv(name, raising=False)


def settings(*arguments: str):
    return cli._settings(cli._parser().parse_args(arguments))


def test_the_token_comes_from_the_environment_and_leaves_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(cli.TOKEN_ENV, f" {TOKEN}\n")
    assert settings("--admin-url", URL).server.token == TOKEN
    assert cli.TOKEN_ENV not in os.environ  # no child process gets it


def test_the_token_comes_from_a_file(tmp_path: Path) -> None:
    file = tmp_path / "token"
    file.write_text(f"{TOKEN}\n")
    assert settings("--admin-url", URL, "--token-file", str(file)).server.token == TOKEN
    assert settings("--admin-url", URL).server.token is None


def test_the_token_comes_from_nowhere_else(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    for option in ("--token", "--admin-token"):
        with pytest.raises(SystemExit):
            settings("--admin-url", URL, option, TOKEN)
    (tmp_path / "token").write_text(TOKEN)
    (tmp_path / "empty").write_text("\n")
    monkeypatch.setenv(cli.TOKEN_ENV, TOKEN)
    with pytest.raises(ConfigError):  # twice
        settings("--admin-url", URL, "--token-file", str(tmp_path / "token"))
    for name in ("empty", "missing"):
        with pytest.raises(ConfigError):
            settings("--admin-url", URL, "--token-file", str(tmp_path / name))
    capsys.readouterr()


def test_the_url_may_come_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(cli.URL_ENV, URL)
    assert settings().server.port == 9


def test_every_option_has_its_effect(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    servers: list[dict[str, object]] = []

    def at(url: str, **options: object) -> object:
        servers.append({"url": url, **options})
        return "the server"

    monkeypatch.setattr(cli.Server, "at", at)
    (tmp_path / "token").write_text(TOKEN)
    (tmp_path / "clickhouse").write_text("http://u:p@127.0.0.1:8123/nunchi\n")
    (tmp_path / "postgres").write_text("postgresql://u:p@127.0.0.1/nunchi")
    given = {
        "--admin-url": "https://capture.example:9443",
        "--token-file": str(tmp_path / "token"),
        "--ca-file": "ca.pem",
        "--client-cert": "client.pem",
        "--client-key": "client.key",
        "--give-up-after": "90",
        "--state-dir": "state",
        "--work-dir": "work",
        "--jobs": "5",
        "--timeout": "3.5",
        "--memory-mib": "700",
        "--max-bundle-mib": "9",
        "--dataset-label": "A dataset",
        "--dataset-origin": "lab",
        "--clickhouse-url-file": str(tmp_path / "clickhouse"),
        "--postgres-url-file": str(tmp_path / "postgres"),
        "--log-level": "debug",
    }
    options = {option for action in cli._parser()._actions for option in action.option_strings}
    assert options - {"-h", "--help"} == set(given), "an option that this test does not know"
    found = settings(*(text for pair in given.items() for text in pair))
    assert found == Settings(
        server="the server",
        state_dir=Path("state"),
        work_dir=Path("work"),
        jobs=5,
        memory=700 * MIB,
        max_bundle=9 * MIB,
        timeout=3.5,
        fast_timeout=3.5,
        label="A dataset",
        origin="lab",
        give_up=90.0,
        databases={
            "clickhouse": "http://u:p@127.0.0.1:8123/nunchi",
            "postgres": "postgresql://u:p@127.0.0.1/nunchi",
        },
    )
    assert servers == [
        {
            "url": "https://capture.example:9443",
            "token": TOKEN,
            "ca_file": Path("ca.pem"),
            "client_cert": Path("client.pem"),
            "client_key": Path("client.key"),
        }
    ]
    # And what is not given is as Settings has it.
    assert settings("--admin-url", URL) == Settings(server="the server")
    assert settings("--admin-url", URL, "--timeout", "90").fast_timeout == FAST_TIMEOUT == 6


def test_a_database_url_comes_from_the_environment_and_leaves_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cli.Server, "at", lambda url, **options: "the server")
    monkeypatch.setenv("NUNCHI_CLICKHOUSE_URL", "http://u:p@127.0.0.1:8123/db")
    found = settings("--admin-url", URL)
    assert found.databases == {"clickhouse": "http://u:p@127.0.0.1:8123/db"}
    assert "NUNCHI_CLICKHOUSE_URL" not in os.environ
    monkeypatch.setenv("NUNCHI_POSTGRES_URL", "postgresql://x")
    (tmp_path / "postgres").write_text("postgresql://y")
    with pytest.raises(ConfigError, match="not both"):
        settings("--admin-url", URL, "--postgres-url-file", str(tmp_path / "postgres"))
    (tmp_path / "empty").write_text("\n")
    with pytest.raises(ConfigError, match="empty"):
        settings("--admin-url", URL, "--clickhouse-url-file", str(tmp_path / "empty"))


@pytest.mark.parametrize(
    "arguments",
    [
        [],
        ["--admin-url", "http://capture.example"],
        ["--admin-url", URL, "--jobs", "0"],
        ["--admin-url", URL, "--timeout", "0"],
        ["--admin-url", URL, "--memory-mib", "-1"],
        ["--admin-url", URL, "--max-bundle-mib", "0"],
        ["--admin-url", URL, "--dataset-label", ""],
        ["--admin-url", URL, "--give-up-after", "59"],
        ["--admin-url", URL, "--give-up-after", "nan"],
    ],
)
def test_bad_settings_end_the_worker_at_once(
    arguments: list[str], capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cli.logging, "basicConfig", lambda **_: None)
    assert cli.main(arguments) == 2
    assert capsys.readouterr().err.startswith("nunchi-analysis-worker: ")


@pytest.mark.skipif(not hasattr(os, "getuid"), reason="no users and modes")
def test_a_work_directory_of_others_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A name in /tmp can be taken by anyone."""
    open_to_all = tmp_path / "open"
    open_to_all.mkdir()
    open_to_all.chmod(0o755)
    link = tmp_path / "link"
    private = tmp_path / "private"
    private.mkdir(mode=0o700)
    link.symlink_to(private)
    for directory in (open_to_all, link):
        with pytest.raises(ConfigError):
            WorkDir(directory)
    WorkDir(private).close()
    monkeypatch.setattr(workdir.os, "getuid", lambda: 4_000_000)
    with pytest.raises(ConfigError):
        WorkDir(private)


class Process:
    """A worker process."""

    def __init__(self, scratch: Path, *arguments: str, **environment: str) -> None:
        group = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {}
        work = ["--work-dir", str(scratch / "work"), "--jobs", "1"]
        self.process = subprocess.Popen(
            [sys.executable, "-m", "nunchi_analysis.worker", *work, *arguments],
            env={**os.environ, **environment},
            stderr=subprocess.PIPE,
            text=True,
            **group,
        )
        self.log = ""
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        assert self.process.stderr is not None
        for text in self.process.stderr:
            self.log += text

    def __enter__(self) -> Process:
        return self

    def __exit__(self, *_: object) -> None:
        self.process.kill()
        self.process.wait(30)


@pytest.mark.parametrize("name", ["SIGTERM", "SIGINT"])
def test_a_signal_ends_the_worker_cleanly(tmp_path: Path, name: str) -> None:
    if os.name == "nt":  # which can send another process of its console nothing else
        name = "CTRL_BREAK_EVENT"
    with FakeAdmin() as api:
        api.seal(bundle("s_first0000"))
        arguments = ["--admin-url", api.url, "--state-dir", str(tmp_path / "state")]
        with Process(tmp_path, *arguments, NUNCHI_ADMIN_TOKEN=TOKEN) as worker:
            eventually(lambda: api.uploaded("s_first0000"), 60)
            worker.process.send_signal(getattr(signal, name))
            assert worker.process.wait(60) == 0
            eventually(lambda: "stopped" in worker.log)
            assert re.match(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ INFO ", worker.log)
            assert TOKEN not in worker.log and "Traceback" not in worker.log
        (_, headers), *_ = api.asked("GET /admin/v1/analysis/pending")
        assert headers["authorization"] == f"Bearer {TOKEN}"
    assert [path.name for path in (tmp_path / "work").iterdir()] == ["lock"]


@pytest.mark.skipif(sys.platform != "linux", reason="looks into /proc")
def test_the_child_processes_know_no_token_and_end_with_the_worker(tmp_path: Path) -> None:
    with (
        FakeAdmin() as api,
        Process(tmp_path, "--admin-url", api.url, NUNCHI_ADMIN_TOKEN=TOKEN) as worker,
    ):
        api.seal(bundle("s_first0000"))
        eventually(lambda: api.uploaded("s_first0000"), 60)
        pid = worker.process.pid
        tasks = Path(f"/proc/{pid}/task").glob("*/children")
        children = [child for task in tasks for child in task.read_text().split()]
        assert children
        for child in children:
            for what in ("environ", "cmdline"):
                assert TOKEN.encode() not in Path(f"/proc/{child}/{what}").read_bytes()
        assert TOKEN.encode() not in Path(f"/proc/{pid}/cmdline").read_bytes()
        worker.process.kill()  # no time to clean up
        worker.process.wait(30)
        eventually(lambda: not any(Path(f"/proc/{child}/cmdline").exists() for child in children))
