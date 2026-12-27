"""In-container driver of the pinned-browser runner.

Runs inside a pinned image (``repro/images/``) as ``python3 -m nunchi_repro.runner.driver``. It
serves the harness page, the SDK build under test and vendored probe scripts from a loopback HTTP
server, drives the browser with Playwright and writes plain JSON results. Only the standard
library and Playwright are imported, so the package source is mounted, not installed.

Every run starts a fresh browser process and every probe gets a fresh browser context. Requests
that do not go to the loopback server are aborted: the runner never reaches third-party sites
(ADR 0004), and runs stay deterministic.
"""

from __future__ import annotations

import argparse
import contextlib
import http.server
import json
import os
import platform
import secrets
import shutil
import socket
import statistics
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
from collections.abc import Iterator, Mapping
from importlib import metadata
from pathlib import Path
from typing import Any

DRIVER_VERSION = 1
IMAGE_INFO = Path("/opt/nunchi/image.json")
# The page origin is part of what the browser reports (script URLs in stack traces, for one), so
# it is the same in every invocation: http://127.0.0.1:8765. The container runs with
# --network none, in a network namespace of its own, so the fixed port cannot collide. Host-side
# tests pass "port": 0 for an ephemeral one.
PAGE_PORT = 8765
# The forward proxy of network.proxy scenarios, in the same network namespace.
PROXY_PORT = 8766
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".map": "application/json",
}


def resolve(roots: Mapping[str, Path], url_path: str) -> Path | None:
    """Maps a request path onto the longest matching root; ``None`` when outside every root."""
    path = urllib.parse.unquote(urllib.parse.urlsplit(url_path).path)
    for prefix in sorted(roots, key=len, reverse=True):
        if not path.startswith(prefix):
            continue
        relative = path[len(prefix) :]
        parts = [part for part in relative.split("/") if part]
        if any(part in {".", ".."} or "\\" in part for part in parts):
            return None
        root = roots[prefix]
        candidate = root.joinpath(*parts) if parts else root / "index.html"
        try:
            candidate.resolve().relative_to(root.resolve())
        except ValueError:
            return None
        return candidate if candidate.is_file() else None
    return None


class LoopbackServer:
    """Static file server on 127.0.0.1 with fixed content types and no caching."""

    def __init__(self, roots: Mapping[str, Path], port: int = PAGE_PORT) -> None:
        self.roots = dict(roots)
        server_roots = self.roots
        # What the kernel knows about each connection served: its round-trip time, segment size
        # and retransmissions, as a server behind the page would see them.
        self.tcp: list[dict[str, Any]] = []
        records = self.tcp

        class Handler(http.server.BaseHTTPRequestHandler):
            # HTTP/1.0: one request per connection, so a record is a connection.
            def finish(self) -> None:
                # Read once the response is sent and acknowledged, so that its retransmissions
                # count; the connection closes after this.
                super().finish()
                info = settled_tcp_info(self.connection)
                if info is not None:
                    # The request path tells the harness's timed fetches from the page's loads.
                    records.append(info | {"path": getattr(self, "path", "")})

            def do_GET(self) -> None:
                target = resolve(server_roots, self.path)
                if target is None:
                    self.send_error(404)
                    return
                body = target.read_bytes()
                self.send_response(200)
                content_type = CONTENT_TYPES.get(target.suffix, "application/octet-stream")
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    @property
    def origin(self) -> str:
        host, port = self.httpd.server_address[:2]
        return f"http://{host}:{port}"

    def __enter__(self) -> LoopbackServer:
        self.thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


def tcp_info(connection: socket.socket) -> dict[str, Any] | None:
    """Round-trip time, segment sizes and retransmissions of a TCP connection (Linux only)."""
    if not hasattr(socket, "TCP_INFO"):
        return None
    try:
        raw = connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 104)
    except OSError:
        return None
    if len(raw) < 104:
        return None
    # struct tcp_info: 8 bytes of u8 fields, then u32 fields from tcpi_rto on.
    fields = struct.unpack_from("<24I", raw, 8)
    return {
        "rttMs": fields[15] / 1000,
        "sndMss": fields[2],
        "advMss": fields[19],
        "unacked": fields[4],
        "totalRetrans": fields[23],
    }


def settled_tcp_info(
    connection: socket.socket, timeout: float = 3.0, step: float = 0.01
) -> dict[str, Any] | None:
    """:func:`tcp_info` once every segment sent is acknowledged, or after ``timeout`` seconds."""
    deadline = time.monotonic() + timeout
    while True:
        info = tcp_info(connection)
        if info is None or info["unacked"] == 0 or time.monotonic() >= deadline:
            return info
        time.sleep(step)


# The query the harness's fetchTimes adds to its requests, so that their connections can be told
# from the page's own loads.
TIMED_FETCH = "?nunchi-rtt"


def timed_records(
    records: list[dict[str, Any]], count: int, timeout: float = 5.0, step: float = 0.02
) -> list[dict[str, Any]]:
    """The records of the ``count`` timed fetches, once their connections have all finished.

    A connection's record lands after its response is acknowledged, which can be after the page
    already has the response; waiting for all of them keeps the last one in the summary.
    """
    deadline = time.monotonic() + timeout
    while True:
        timed = [record for record in list(records) if record["path"].endswith(TIMED_FETCH)]
        if len(timed) >= count or time.monotonic() >= deadline:
            return timed
        time.sleep(step)


def tcp_summary(records: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not records:
        return None
    return {
        "connections": len(records),
        "rttMedianMs": statistics.median(record["rttMs"] for record in records),
        "mss": max(record["sndMss"] for record in records),
        "totalRetrans": sum(record["totalRetrans"] for record in records),
    }


class RelayProxy:
    """HTTP forward proxy on 127.0.0.1 that relays requests for one origin, nothing else.

    It reads the first request's head, refuses ``CONNECT`` and every other origin, and then
    splices the connection to the loopback server, which reads absolute-form request targets.
    """

    def __init__(self, upstream: tuple[str, int], port: int = PROXY_PORT) -> None:
        self.upstream = upstream
        self.origin = f"http://{upstream[0]}:{upstream[1]}/"
        self.listener = socket.create_server(("127.0.0.1", port))
        self.connections = 0
        self.refused = 0
        self._lock = threading.Lock()
        self._closed = threading.Event()
        self.thread = threading.Thread(target=self._serve, daemon=True)

    @property
    def server(self) -> str:
        return f"http://127.0.0.1:{self.listener.getsockname()[1]}"

    def __enter__(self) -> RelayProxy:
        self.thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._closed.set()
        self.listener.close()

    def _serve(self) -> None:
        while not self._closed.is_set():
            try:
                client, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    def _handle(self, client: socket.socket) -> None:
        with client:
            head = b""
            while b"\r\n\r\n" not in head and len(head) < 65536:
                chunk = client.recv(65536)
                if not chunk:
                    return
                head += chunk
            method, _, rest = head.partition(b" ")
            target = rest.split(b" ", 1)[0].decode("latin-1")
            if method == b"CONNECT" or not target.startswith(self.origin):
                with self._lock:
                    self.refused += 1
                client.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                return
            with self._lock:
                self.connections += 1
            with socket.create_connection(self.upstream) as upstream:
                upstream.sendall(head)
                pump = threading.Thread(target=_pump, args=(upstream, client), daemon=True)
                pump.start()
                _pump(client, upstream)
                pump.join()


def _pump(source: socket.socket, sink: socket.socket) -> None:
    try:
        while chunk := source.recv(65536):
            sink.sendall(chunk)
    except OSError:
        pass
    with contextlib.suppress(OSError):
        sink.shutdown(socket.SHUT_WR)


@contextlib.contextmanager
def virtual_display(display: Mapping[str, int] | None) -> Iterator[dict[str, str] | None]:
    """Starts Xvfb with the given screen for headed browsers.

    Yields the environment a client needs (``DISPLAY`` and ``XAUTHORITY``). The display listens
    on no TCP port and admits only clients that hold a random cookie, in a file only this user can
    read, so that other users of a shared host cannot connect to it.
    """
    if not display:
        yield None
        return
    if shutil.which("Xvfb") is None:
        raise RuntimeError("this environment runs the browser on a virtual display: install Xvfb")
    screen = f"{display['width']}x{display['height']}x{display['depth']}"
    with tempfile.TemporaryDirectory(prefix="nunchi-x-") as scratch:
        authority = Path(scratch) / "Xauthority"
        authority.write_bytes(xauth_entry(secrets.token_bytes(16)))
        authority.chmod(0o600)
        read, write = os.pipe()
        command = ["Xvfb", "-displayfd", str(write), "-screen", "0", screen, "-nolisten", "tcp"]
        process = subprocess.Popen(
            [*command, "-auth", str(authority)],
            pass_fds=(write,),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        os.close(write)
        try:
            with os.fdopen(read) as pipe:
                number = pipe.readline().strip()
            if not number:
                raise RuntimeError("Xvfb did not start")
            yield {"DISPLAY": f":{number}", "XAUTHORITY": str(authority)}
        finally:
            process.terminate()
            process.wait(timeout=10)


def xauth_entry(cookie: bytes) -> bytes:
    """One Xauthority entry with an MIT-MAGIC-COOKIE-1 for any address and display number."""

    def counted(data: bytes) -> bytes:
        return struct.pack(">H", len(data)) + data

    family_wild = 0xFFFF
    return (
        struct.pack(">H", family_wild)
        + counted(b"")  # address: any
        + counted(b"")  # display number: any
        + counted(b"MIT-MAGIC-COOKIE-1")
        + counted(cookie)
    )


def _runtime(browser_version: str) -> dict[str, Any]:
    image = json.loads(IMAGE_INFO.read_text(encoding="utf-8")) if IMAGE_INFO.is_file() else None
    return {
        "driver": DRIVER_VERSION,
        "browserVersion": browser_version,
        "playwright": metadata.version("playwright"),
        "python": platform.python_version(),
        "machine": platform.machine(),
        "image": image,
    }


def _run_probe(context: Any, origin: str, probe: Mapping[str, Any], timeout_ms: int) -> Any:
    page = context.new_page()
    page.set_default_timeout(timeout_ms)
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(f"{origin}/index.html", wait_until="load")
    page.wait_for_function("() => window.nunchiHarness !== undefined")
    if probe["kind"] == "sdk":
        output = page.evaluate("(o) => window.nunchiHarness.runSdk(o)", dict(probe))
    elif probe["kind"] == "script":
        output = page.evaluate("(o) => window.nunchiHarness.runScript(o)", dict(probe))
    else:
        raise ValueError(f"unknown probe kind {probe['kind']!r}")
    page.close()
    return {"output": output, "pageErrors": errors}


def netem_args(netem: Mapping[str, Any]) -> list[str]:
    """netem parameters: one-way delay with jitter, and per-packet loss."""
    args: list[str] = []
    delay = float(netem.get("delayMs") or 0)
    if delay:
        args += ["delay", f"{delay:g}ms"]
        jitter = float(netem.get("jitterMs") or 0)
        if jitter:
            args.append(f"{jitter:g}ms")
    loss = float(netem.get("lossPercent") or 0)
    if loss:
        args += ["loss", f"{loss:g}%"]
    return args


def network_commands(network: Mapping[str, Any], proxy_port: int = PROXY_PORT) -> list[list[str]]:
    """tc and ip commands that shape the namespace's loopback for a network scenario.

    Every packet crosses ``lo`` once. Without a proxy every packet is shaped. With one, only the
    packets to and from the proxy port are: a prio qdisc sends everything else to an unshaped
    band and two u32 filters send the browser-proxy leg to the netem band.
    """
    commands: list[list[str]] = []
    if network.get("mtu"):
        commands.append(["ip", "link", "set", "dev", "lo", "mtu", str(int(network["mtu"]))])
    netem = network.get("netem")
    if not netem:
        return commands
    tc = ["tc", "qdisc", "replace", "dev", "lo", "root"]
    if not network.get("proxy"):
        commands.append([*tc, "netem", *netem_args(netem)])
        return commands
    commands.append([*tc, "handle", "1:", "prio", "bands", "3", "priomap", *["1"] * 16])
    shaped = ["tc", "qdisc", "add", "dev", "lo", "parent", "1:3", "handle", "30:", "netem"]
    commands.append([*shaped, *netem_args(netem)])
    match = ["tc", "filter", "add", "dev", "lo", "parent", "1:", "protocol", "ip", "prio", "1"]
    for direction in ("dport", "sport"):
        commands.append([*match, "u32", "match", "ip", direction, str(proxy_port), "0xffff"])
        commands[-1] += ["flowid", "1:3"]
    return commands


def apply_network(job: Mapping[str, Any]) -> dict[str, Any] | None:
    network = job.get("network")
    if not network:
        return None
    for command in network_commands(network, int(job.get("proxyPort", PROXY_PORT))):
        subprocess.run(command, check=True, capture_output=True, text=True)
    shown = subprocess.run(
        ["tc", "qdisc", "show", "dev", "lo"], check=True, capture_output=True, text=True
    )
    return dict(network) | {"qdisc": " | ".join(shown.stdout.split("\n")).strip(" |")}


def proxy_launch(engine: str, server: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """Playwright launch options and Firefox prefs that send loopback traffic to the proxy."""
    if engine == "chromium":
        # Chromium never proxies loopback addresses unless the bypass list removes the rule.
        return {"proxy": {"server": server, "bypass": "<-loopback>"}}, {}
    if engine == "firefox":
        return {"proxy": {"server": server}}, {
            "network.proxy.allow_hijacking_localhost": True,
            "network.proxy.no_proxies_on": "",
        }
    return {"proxy": {"server": server}}, {}


def pin_cpus(cpus: int | None) -> list[int] | None:
    """Restricts this process (and the browsers it starts) to the first ``cpus`` CPUs."""
    if not cpus:
        return None
    if not hasattr(os, "sched_setaffinity"):
        raise RuntimeError("hardware.cpus needs CPU affinity, which this platform lacks")
    available = sorted(os.sched_getaffinity(0))
    if len(available) < cpus:
        raise RuntimeError(f"hardware.cpus is {cpus}, but only {len(available)} CPUs are available")
    chosen = available[:cpus]
    os.sched_setaffinity(0, chosen)
    return chosen


def run(job: Mapping[str, Any]) -> dict[str, Any]:
    from playwright.sync_api import sync_playwright  # only available inside the image

    cpus = pin_cpus(job.get("cpus"))
    network = apply_network(job)
    roots = {"/": Path(job["harness"]), "/sdk/": Path(job["sdk"])}
    if job.get("vendor"):
        roots["/vendor/"] = Path(job["vendor"])
    runs: list[dict[str, Any]] = []
    browser_version = ""
    timeout_ms = int(job.get("timeoutMs", 60000))
    context_options = dict(job.get("contextOptions", {}))
    port = int(job.get("port", PAGE_PORT))
    engine_name = job.get("engine", "chromium")
    with contextlib.ExitStack() as stack:
        server = stack.enter_context(LoopbackServer(roots, port))
        display = stack.enter_context(virtual_display(job.get("display")))
        proxy = None
        if (network or {}).get("proxy"):
            host, server_port = server.httpd.server_address[:2]
            proxy = stack.enter_context(
                RelayProxy((host, server_port), int(job.get("proxyPort", PROXY_PORT)))
            )
        playwright = stack.enter_context(sync_playwright())
        origin = server.origin
        engine = getattr(playwright, engine_name)
        launch: dict[str, Any] = {"headless": display is None}
        if job.get("launchArgs"):
            launch["args"] = list(job["launchArgs"])
        if display is not None:
            launch["env"] = dict(os.environ) | display
        if job.get("channel"):
            launch["channel"] = job["channel"]
        prefs = dict(job.get("firefoxUserPrefs") or {})
        if proxy is not None:
            options, proxy_prefs = proxy_launch(engine_name, proxy.server)
            launch |= options
            prefs |= proxy_prefs
        if prefs:
            launch["firefox_user_prefs"] = prefs
        blocked: list[str] = []

        def gate(route: Any) -> None:
            # Loopback only: block everything else (third-party sites, telemetry, fonts, ...).
            if route.request.url.startswith(origin + "/"):
                route.continue_()
            else:
                blocked.append(route.request.url)
                route.abort("blockedbyclient")

        def new_context(browser: Any) -> Any:
            context = browser.new_context(**context_options)
            context.route("**/*", gate)
            return context

        for index in range(int(job.get("runs", 1))):
            blocked.clear()
            browser = engine.launch(**launch)
            browser_version = browser.version
            try:
                context = new_context(browser)
                page = context.new_page()
                page.set_default_timeout(timeout_ms)
                page.goto(f"{origin}/index.html", wait_until="load")
                page.wait_for_function("() => window.nunchiHarness !== undefined")
                check = page.evaluate("() => window.nunchiHarness.envCheck()")
                server.tcp.clear()
                relayed = proxy.connections if proxy else 0
                times = page.evaluate("() => window.nunchiHarness.fetchTimes(9)")
                measured: dict[str, Any] = {
                    "fetchMedianMs": statistics.median(times),
                    "fetchTimesMs": times,
                }
                tcp = tcp_summary(timed_records(server.tcp, len(times)))
                if tcp is not None:
                    # Fewer records than fetches: some connections never finished in time.
                    measured["serverTcp"] = tcp | {"expected": len(times)}
                if network:
                    measured["qdisc"] = network["qdisc"]
                if proxy is not None:
                    measured["proxyConnections"] = proxy.connections - relayed
                context.close()
                probes: dict[str, Any] = {}
                for probe in job.get("probes", ()):
                    context = new_context(browser)
                    probes[probe["name"]] = _run_probe(context, origin, probe, timeout_ms)
                    context.close()
            finally:
                browser.close()
            runs.append(
                {
                    "index": index,
                    "envCheck": check,
                    "network": measured,
                    "probes": probes,
                    "blocked": list(blocked),
                }
            )
    runtime = _runtime(browser_version) | {"network": network, "cpus": cpus}
    return {"runtime": runtime, "origin": origin, "runs": runs}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--job", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)
    job = json.loads(args.job.read_text(encoding="utf-8"))
    try:
        result = run(job)
    except Exception:
        args.out.write_text(json.dumps({"error": traceback.format_exc()}), encoding="utf-8")
        return 1
    args.out.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
