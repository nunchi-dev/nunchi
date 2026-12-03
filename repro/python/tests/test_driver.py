import inspect
import socket
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from nunchi_repro.runner.driver import (
    PAGE_PORT,
    PREPARATION_ATTEMPTS,
    LoopbackServer,
    PreparationError,
    netem_command,
    resolve,
    run_prepared,
)


@pytest.fixture
def roots(tmp_path: Path) -> dict[str, Path]:
    harness = tmp_path / "harness"
    sdk = tmp_path / "sdk"
    (sdk / "core").mkdir(parents=True)
    harness.mkdir()
    (harness / "index.html").write_text("<!doctype html>")
    (harness / "harness.js").write_text("export {};")
    (sdk / "index.js").write_text("export {};")
    (sdk / "core" / "runner.js").write_text("export {};")
    (tmp_path / "secret.txt").write_text("outside")
    return {"/": harness, "/sdk/": sdk}


def test_paths_map_onto_the_longest_root(roots: dict[str, Path]) -> None:
    assert resolve(roots, "/") == roots["/"] / "index.html"
    assert resolve(roots, "/harness.js?x=1") == roots["/"] / "harness.js"
    assert resolve(roots, "/sdk/core/runner.js") == roots["/sdk/"] / "core" / "runner.js"
    assert resolve(roots, "/missing.js") is None


def test_traversal_is_refused(roots: dict[str, Path]) -> None:
    for path in (
        "/../secret.txt",
        "/sdk/../../secret.txt",
        "/%2e%2e/secret.txt",
        "/sdk/..%5csecret",
    ):
        assert resolve(roots, path) is None


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def test_the_page_origin_is_fixed(roots: dict[str, Path]) -> None:
    # The origin ends up in what the browser reports (stack traces carry script URLs), so every
    # invocation must use the same one; inside the container nothing else can hold the port.
    assert PAGE_PORT == 8765
    assert inspect.signature(LoopbackServer).parameters["port"].default == PAGE_PORT
    port = free_port()
    with LoopbackServer(roots, port) as first:
        assert first.origin == f"http://127.0.0.1:{port}"
    with LoopbackServer(roots, port) as second:  # the same origin in the next invocation
        assert second.origin == first.origin


def test_loopback_server_serves_modules(roots: dict[str, Path]) -> None:
    with LoopbackServer(roots, 0) as server:
        assert server.origin.startswith("http://127.0.0.1:")
        with urllib.request.urlopen(f"{server.origin}/sdk/index.js") as response:
            assert response.headers["Content-Type"].startswith("text/javascript")
            assert response.headers["Cache-Control"] == "no-store"
            assert response.read() == b"export {};"
        with pytest.raises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(f"{server.origin}/../secret.txt")
        assert error.value.code == 404


def test_netem_command_delays_loopback() -> None:
    assert netem_command(40.0) == [
        "tc",
        "qdisc",
        "replace",
        "dev",
        "lo",
        "root",
        "netem",
        "delay",
        "40ms",
    ]
    assert netem_command(12.5)[-1] == "12.5ms"


def attempts_returning(*outputs: object) -> tuple[list[int], Callable[[], dict[str, Any]]]:
    calls: list[int] = []

    def attempt() -> dict[str, Any]:
        calls.append(len(calls))
        return {"output": outputs[len(calls) - 1], "pageErrors": []}

    return calls, attempt


def test_a_prepared_page_runs_the_probe_once() -> None:
    calls, attempt = attempts_returning({"outputs": []}, {"outputs": []})
    assert run_prepared(attempt) == {"output": {"outputs": []}, "pageErrors": []}
    assert calls == [0]
    calls, attempt = attempts_returning([1, 2])  # script probes return any JSON value
    assert run_prepared(attempt)["output"] == [1, 2]


def test_a_page_that_could_not_be_prepared_is_replaced() -> None:
    stuck = {"preparationError": "the HRTF database for 44100 Hz did not load within 10000 ms"}
    calls, attempt = attempts_returning(stuck, stuck, {"outputs": []})
    result = run_prepared(attempt)
    assert calls == [0, 1, 2]  # one fresh context per attempt
    assert result["output"] == {"outputs": []}
    assert result["preparationFailures"] == [stuck["preparationError"]] * 2


def test_preparation_gives_up_after_three_attempts() -> None:
    assert PREPARATION_ATTEMPTS == 3
    calls, attempt = attempts_returning(*[{"preparationError": f"stuck {i}"} for i in range(4)])
    with pytest.raises(PreparationError, match="could not be prepared in 3 attempts: stuck 2"):
        run_prepared(attempt)
    assert calls == [0, 1, 2]
