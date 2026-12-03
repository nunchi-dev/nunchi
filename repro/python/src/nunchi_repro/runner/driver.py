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
import functools
import http.server
import json
import platform
import subprocess
import sys
import threading
import traceback
import urllib.parse
from collections.abc import Callable, Mapping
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
# The harness prepares the page before an SDK probe collects anything (repro/harness/hrtf.js) and
# reports a failed preparation instead of a result. Such a page is replaced: the probe runs again
# in a new browser context, which gets a new renderer process. Nothing measured is repeated.
PREPARATION_ATTEMPTS = 3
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

        class Handler(http.server.BaseHTTPRequestHandler):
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


class PreparationError(RuntimeError):
    """Raised when no attempt could prepare the page for a probe."""


def run_prepared(
    attempt: Callable[[], dict[str, Any]], attempts: int = PREPARATION_ATTEMPTS
) -> dict[str, Any]:
    """Runs ``attempt`` (one probe in a fresh context) until the harness could prepare its page.

    Earlier failures are kept in the result as ``preparationFailures``.
    """
    failures: list[str] = []
    for _ in range(attempts):
        result = attempt()
        output = result.get("output")
        failure = output.get("preparationError") if isinstance(output, dict) else None
        if failure is None:
            if failures:
                result["preparationFailures"] = failures
            return result
        failures.append(str(failure))
    raise PreparationError(f"the page could not be prepared in {attempts} attempts: {failures[-1]}")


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


def netem_command(delay_ms: float) -> list[str]:
    """tc command that delays every loopback packet (both directions pass ``lo`` once)."""
    return ["tc", "qdisc", "replace", "dev", "lo", "root", "netem", "delay", f"{delay_ms:g}ms"]


def apply_network(job: Mapping[str, Any]) -> dict[str, Any] | None:
    delay = job.get("netemDelayMs")
    if not delay:
        return None
    subprocess.run(netem_command(float(delay)), check=True, capture_output=True, text=True)
    shown = subprocess.run(
        ["tc", "qdisc", "show", "dev", "lo"], check=True, capture_output=True, text=True
    )
    return {"netemDelayMs": delay, "qdisc": shown.stdout.strip()}


def _run_in_new_context(
    new_context: Callable[[Any], Any],
    browser: Any,
    origin: str,
    probe: Mapping[str, Any],
    timeout_ms: int,
) -> dict[str, Any]:
    context = new_context(browser)
    try:
        return _run_probe(context, origin, probe, timeout_ms)
    finally:
        context.close()


def run(job: Mapping[str, Any]) -> dict[str, Any]:
    from playwright.sync_api import sync_playwright  # only available inside the image

    network = apply_network(job)
    roots = {"/": Path(job["harness"]), "/sdk/": Path(job["sdk"])}
    if job.get("vendor"):
        roots["/vendor/"] = Path(job["vendor"])
    runs: list[dict[str, Any]] = []
    browser_version = ""
    timeout_ms = int(job.get("timeoutMs", 60000))
    context_options = dict(job.get("contextOptions", {}))
    port = int(job.get("port", PAGE_PORT))
    with LoopbackServer(roots, port) as server, sync_playwright() as playwright:
        origin = server.origin
        engine = getattr(playwright, job.get("engine", "chromium"))
        launch: dict[str, Any] = {"headless": True, "args": list(job.get("launchArgs", ()))}
        if job.get("channel"):
            launch["channel"] = job["channel"]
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
                fetch_ms = page.evaluate("() => window.nunchiHarness.fetchRtt()")
                context.close()
                probes: dict[str, Any] = {}
                for probe in job.get("probes", ()):
                    attempt = functools.partial(
                        _run_in_new_context, new_context, browser, origin, probe, timeout_ms
                    )
                    probes[probe["name"]] = run_prepared(attempt)
            finally:
                browser.close()
            runs.append(
                {
                    "index": index,
                    "envCheck": check,
                    "network": {"fetchMedianMs": fetch_ms},
                    "probes": probes,
                    "blocked": list(blocked),
                }
            )
    runtime = _runtime(browser_version) | {"network": network}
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
