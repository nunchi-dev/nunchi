import inspect
import os
import shutil
import socket
import struct
import threading
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from nunchi_repro.runner.driver import (
    PAGE_PORT,
    TIMED_FETCH,
    LoopbackServer,
    RelayProxy,
    netem_args,
    network_commands,
    pin_cpus,
    proxy_launch,
    resolve,
    settled_tcp_info,
    tcp_summary,
    timed_records,
    virtual_display,
    xauth_entry,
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


def test_netem_args_carry_delay_jitter_and_loss() -> None:
    assert netem_args({"delayMs": 40.0}) == ["delay", "40ms"]
    assert netem_args({"delayMs": 12.5, "jitterMs": 5}) == ["delay", "12.5ms", "5ms"]
    assert netem_args({"delayMs": 50, "jitterMs": 20, "lossPercent": 2}) == [
        "delay",
        "50ms",
        "20ms",
        "loss",
        "2%",
    ]
    assert netem_args({"lossPercent": 1.5}) == ["loss", "1.5%"]


def test_network_commands_shape_all_of_loopback_without_a_proxy() -> None:
    assert network_commands({"netem": {"delayMs": 40}}) == [
        ["tc", "qdisc", "replace", "dev", "lo", "root", "netem", "delay", "40ms"],
    ]
    assert network_commands({"mtu": 1420}) == [["ip", "link", "set", "dev", "lo", "mtu", "1420"]]
    assert network_commands({"proxy": "http"}) == []


def test_network_commands_shape_only_the_proxy_leg() -> None:
    commands = network_commands({"netem": {"delayMs": 75}, "proxy": "http", "mtu": 1300}, 8766)
    assert commands[0] == ["ip", "link", "set", "dev", "lo", "mtu", "1300"]
    assert commands[1][:9] == [
        "tc",
        "qdisc",
        "replace",
        "dev",
        "lo",
        "root",
        "handle",
        "1:",
        "prio",
    ]
    assert commands[1][-16:] == ["1"] * 16  # every priority goes to the unshaped band 1:2
    assert commands[2][-3:] == ["netem", "delay", "75ms"]
    assert "1:3" in commands[2]
    filters = commands[3:]
    assert [f[f.index("match") + 2] for f in filters] == ["dport", "sport"]
    assert all(f[f.index("match") + 3] == "8766" and f[-1] == "1:3" for f in filters)


def test_relay_proxy_relays_one_origin_and_refuses_the_rest(roots: dict[str, Path]) -> None:
    with LoopbackServer(roots, 0) as server:
        host, port = server.httpd.server_address[:2]
        with RelayProxy((host, port), 0) as proxy:
            # Raw sockets: urllib would skip the proxy for 127.0.0.1 when no_proxy is set.
            def ask(request: bytes) -> bytes:
                with socket.create_connection(proxy.listener.getsockname()) as client:
                    client.sendall(request)
                    client.shutdown(socket.SHUT_WR)
                    reply = b""
                    while chunk := client.recv(65536):
                        reply += chunk
                    return reply

            target = f"{server.origin}/sdk/index.js".encode()
            reply = ask(b"GET " + target + b" HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
            assert reply.startswith(b"HTTP/1.0 200") or reply.startswith(b"HTTP/1.1 200")
            assert reply.endswith(b"export {};")
            assert ask(b"GET http://example.invalid/ HTTP/1.1\r\n\r\n").startswith(b"HTTP/1.1 403")
            assert ask(b"CONNECT example.invalid:443 HTTP/1.1\r\n\r\n").startswith(b"HTTP/1.1 403")
            assert proxy.connections == 1
            assert proxy.refused == 2


def test_proxy_launch_lets_each_engine_proxy_loopback() -> None:
    options, prefs = proxy_launch("chromium", "http://127.0.0.1:8766")
    assert options == {"proxy": {"server": "http://127.0.0.1:8766", "bypass": "<-loopback>"}}
    assert prefs == {}
    options, prefs = proxy_launch("firefox", "http://127.0.0.1:8766")
    assert options == {"proxy": {"server": "http://127.0.0.1:8766"}}
    assert prefs["network.proxy.allow_hijacking_localhost"] is True
    assert prefs["network.proxy.no_proxies_on"] == ""


def test_tcp_summary_takes_medians() -> None:
    assert tcp_summary([]) is None
    summary = tcp_summary(
        [
            {"rttMs": 1.0, "sndMss": 1248, "advMss": 1260, "totalRetrans": 0},
            {"rttMs": 3.0, "sndMss": 1248, "advMss": 1260, "totalRetrans": 2},
            {"rttMs": 2.0, "sndMss": 1248, "advMss": 1260, "totalRetrans": 1},
        ]
    )
    assert summary == {"connections": 3, "rttMedianMs": 2.0, "mss": 1248, "totalRetrans": 3}


def test_no_display_and_no_pinning_by_default() -> None:
    with virtual_display(None) as display:
        assert display is None
    assert pin_cpus(None) is None


def test_the_display_cookie_is_one_wildcard_entry() -> None:
    entry = xauth_entry(b"\x01" * 16)
    assert entry[:2] == b"\xff\xff"  # FamilyWild: any address
    assert entry[2:6] == b"\x00\x00\x00\x00"  # no address, no display number: any
    assert entry[6:8] == struct.pack(">H", 18) and entry[8:26] == b"MIT-MAGIC-COOKIE-1"
    assert entry[26:] == struct.pack(">H", 16) + b"\x01" * 16


def x11_setup(display: str, cookie: bytes | None) -> int:
    """First byte of the X server's answer to a connection setup: 1 accepts, 0 refuses.

    A refusing server may also close the connection before its answer is read, which counts as 0.
    """
    name, data = (b"MIT-MAGIC-COOKIE-1", cookie) if cookie else (b"", b"")

    def padded(value: bytes) -> bytes:
        return value + b"\x00" * (-len(value) % 4)

    request = struct.pack("<cxHHHHxx", b"l", 11, 0, len(name), len(data))
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(10)
        client.connect(f"/tmp/.X11-unix/X{display.lstrip(':')}")
        try:
            client.sendall(request + padded(name) + padded(data))
            answer = client.recv(1)
        except (ConnectionResetError, BrokenPipeError):
            return 0
        return answer[0] if answer else 0


@pytest.mark.skipif(shutil.which("Xvfb") is None, reason="needs Xvfb")
def test_the_virtual_display_admits_only_the_cookie_holder() -> None:
    # A Firefox spec run by local-playwright starts Xvfb on the host: other users there must not
    # be able to watch or drive the browser.
    with virtual_display({"width": 640, "height": 480, "depth": 24}) as env:
        assert env is not None and set(env) == {"DISPLAY", "XAUTHORITY"}
        authority = Path(env["XAUTHORITY"])
        assert authority.stat().st_mode & 0o077 == 0
        cookie = authority.read_bytes()[-16:]
        assert x11_setup(env["DISPLAY"], cookie) == 1
        assert x11_setup(env["DISPLAY"], None) == 0
        assert x11_setup(env["DISPLAY"], os.urandom(16)) == 0
    assert not authority.exists()


def test_retransmissions_are_read_once_the_response_is_acknowledged() -> None:
    listener = socket.create_server(("127.0.0.1", 0))
    accepted: list[socket.socket] = []
    thread = threading.Thread(target=lambda: accepted.append(listener.accept()[0]))
    thread.start()
    with listener, socket.create_connection(listener.getsockname()) as client:
        thread.join()
        with accepted[0] as server:
            sent = 400_000
            sender = threading.Thread(target=lambda: server.sendall(b"x" * sent))
            sender.start()
            received = 0
            while received < sent:
                received += len(client.recv(1 << 20))
            sender.join()
            info = settled_tcp_info(server, timeout=2.0)
    if info is not None:  # Linux
        assert set(info) == {"rttMs", "sndMss", "advMss", "unacked", "totalRetrans"}
        assert info["unacked"] == 0  # everything sent was acknowledged before the read


def test_the_summary_waits_for_the_last_timed_connection() -> None:
    # repro-core-r11-3: a record lands once its response is acknowledged, which can be after the
    # page has its fetch result; a page load from before the timing does not count.
    record = {"rttMs": 1.0, "sndMss": 1248, "advMss": 1260, "unacked": 0, "totalRetrans": 0}
    records = [record | {"path": "/index.html"}]
    records += [record | {"path": f"/index.html{TIMED_FETCH}"} for _ in range(8)]
    late = threading.Timer(
        0.2, lambda: records.append(record | {"path": f"/index.html{TIMED_FETCH}"})
    )
    late.start()
    timed = timed_records(records, 9, timeout=5.0)
    late.join()
    assert len(timed) == 9
    assert all(item["path"].endswith(TIMED_FETCH) for item in timed)
    assert len(timed_records(records[:3], 9, timeout=0.05)) == 2  # gives up after the timeout


def test_the_harness_marks_its_timed_fetches() -> None:
    harness = (Path(__file__).resolve().parents[2] / "harness" / "harness.js").read_text()
    assert f"fetch('/index.html{TIMED_FETCH}'" in harness
