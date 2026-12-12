"""What the worker's tests share: bundles, a fake admin API, and the real capture server.

Nothing here leaves the loopback interface, and every value is made up or recorded from the lab
browsers of ``adapters/fixtures/golden``.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import http.client
import http.server
import io
import json
import os
import re
import shutil
import socket
import socketserver
import subprocess
import tarfile
import threading
import time
import uuid
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import parse_qs, urlsplit

from synthetic import chrome_windows_session, server_records

from nunchi_analysis.canonical import canonical_bytes
from nunchi_analysis.worker import dataset as dataset_module
from nunchi_analysis.worker import service as service_module
from nunchi_analysis.worker.bundletar import manifest_root
from nunchi_analysis.worker.client import Server
from nunchi_analysis.worker.result import RECORDED_SIGNALS, Record
from nunchi_analysis.worker.service import Settings, Worker

REPOSITORY = Path(__file__).resolve().parents[2]
GOLDEN = Path(__file__).parent / "adapters" / "fixtures" / "golden"
DEMO = "https://demo.example"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def line(value: Any) -> bytes:
    return canonical_bytes(value) + b"\n"


def eventually(
    check: Callable[[], Any], within: float = 60.0, what: str = "", every: float = 0.02
) -> Any:
    """The first true value of ``check``, which is called until it has one."""
    deadline = time.monotonic() + within
    while not (value := check()):
        assert time.monotonic() < deadline, what or "it did not happen in time"
        time.sleep(every)
    return value


def schema_problems(value: Any, name: str, definition: str = "") -> list[str]:
    """What the schema ``schemas/<name>.schema.json``, or a definition of it, has against a
    value. Knows the keywords that these schemas use."""
    document = json.loads((REPOSITORY / "schemas" / f"{name}.schema.json").read_text("utf-8"))
    types = {
        "array": list,
        "boolean": bool,
        "integer": int,
        "null": type(None),
        "number": (int, float),
        "object": dict,
        "string": str,
    }

    def is_a(value: Any, kind: str) -> bool:
        if isinstance(value, bool) and kind in ("integer", "number"):
            return False
        return isinstance(value, types[kind])

    def check(value: Any, schema: dict[str, Any], at: str) -> list[str]:
        if "$ref" in schema:
            return check(value, document["$defs"][schema["$ref"].rpartition("/")[2]], at)
        kinds = schema.get("type", [])
        kinds = [kinds] if isinstance(kinds, str) else kinds
        if kinds and not any(is_a(value, kind) for kind in kinds):
            return [f"{at}: not a {kinds}"]
        found: list[str] = []
        if "const" in schema and value != schema["const"]:
            found.append(f"{at}: not {schema['const']}")
        if "enum" in schema and value not in schema["enum"]:
            found.append(f"{at}: none of {schema['enum']}")
        for union in ("anyOf", "oneOf"):
            if union in schema and all(check(value, option, at) for option in schema[union]):
                found.append(f"{at}: none of {union}")
        if isinstance(value, str):
            if not schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", 10**9):
                found.append(f"{at}: length")
            if "pattern" in schema and not re.search(schema["pattern"], value):
                found.append(f"{at}: does not match {schema['pattern']}")
        elif isinstance(value, (int, float)) and not isinstance(value, bool):
            low, high = schema.get("minimum", float("-inf")), schema.get("maximum", float("inf"))
            if not low <= value <= high:
                found.append(f"{at}: {value} is out of range")
        elif isinstance(value, list):
            if not schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", 10**9):
                found.append(f"{at}: number of items")
            for index, item in enumerate(value):
                found += check(item, schema.get("items", {}), f"{at}/{index}")
        elif isinstance(value, dict):
            properties = schema.get("properties", {})
            found += [f"{at}: no {key}" for key in schema.get("required", []) if key not in value]
            others = schema.get("additionalProperties", {})
            for key, item in value.items():
                found += check(key, schema.get("propertyNames", {}), f"{at}/{key}")
                if key not in properties and others is False:
                    found.append(f"{at}: unexpected {key}")
                else:
                    inner = properties.get(key, others)
                    found += check(item, inner if isinstance(inner, dict) else {}, f"{at}/{key}")
        return found

    return check(value, document["$defs"][definition] if definition else document, "")


# ── Bundles ─────────────────────────────────────────────────────────────────────────────────────


@dataclass
class Bundle:
    """An exported bundle: its manifest's digest, its inputs' digest and its tar, and the size
    that its manifest gives it."""

    sid: str
    manifest: str
    inputs: str
    tar: bytes = field(repr=False)
    size: int = 0


def tar_of(entries: Iterable[tuple[str, bytes]]) -> bytes:
    """A tar like the capture server's."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for name, data in entries:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


def manifest_of(sid: str, files: Mapping[str, bytes], **fields: Any) -> dict[str, Any]:
    """A manifest of a visitor's bundle that holds ``files``."""
    manifest: dict[str, Any] = {
        "bundleVersion": 1,
        "collectors": [],
        "consentLevel": "T1",
        "createdAt": "2026-12-10T09:00:00.000Z",
        "files": [
            {
                "bytes": len(data),
                "mediaType": "application/x-ndjson",
                "path": path,
                "role": "client-raw" if path.startswith("client/") else "network-raw",
                "sha256": sha256(data),
            }
            for path, data in sorted(files.items())
        ],
        "origin": "visitor",
        "registryVersion": "0.3.0",
        "retainUntil": "2099-01-09T09:00:00.000Z",
        "sdk": {"buildHash": "test", "version": "0.0.0"},
        "segments": [
            {
                "attempt": 1,
                "mode": "full",
                "payloadId": "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b",
                "receivedAt": "2026-12-10T09:00:01.000Z",
            }
        ],
        "server": {"buildHash": "test", "version": "0.0.0"},
        "sessionId": sid,
        **fields,
    }
    manifest["merkleRoot"] = manifest_root(manifest)
    return manifest


def session_files(
    client: Iterable[Mapping[str, Any]] | None = None, stored_id: str | None = None
) -> dict[str, bytes]:
    """The files of a session of Chrome on Windows."""
    client = chrome_windows_session() if client is None else client
    server = list(server_records())
    if stored_id is not None:
        audit = {"id": "storage.persistence-audit", "v": 1, "ctx": "server", "ok": True, "ms": 0}
        server.append({**audit, "raw": {"firstPartyId": stored_id}})
    return {
        "client/signals.jsonl": b"".join(line(record) for record in client),
        "network/signals.jsonl": b"".join(line(record) for record in server),
        "derived/network.json": line(
            {"algorithms": {}, "derivedVersion": 1, "values": {"ja4": "t13d1516h2_x_y"}}
        ),
    }


def bundle(sid: str, files: Mapping[str, bytes] | None = None, **fields: Any) -> Bundle:
    """A bundle of ``files``, by default a session of Chrome on Windows."""
    files = session_files() if files is None else files
    manifest = line(manifest_of(sid, files, **fields))
    entries = [("manifest.json", manifest), *sorted(files.items())]
    inputs = sha256(repr(sorted((path, sha256(data)) for path, data in files.items())).encode())
    size = sum(len(data) for _, data in entries)
    return Bundle(sid, sha256(manifest), inputs, tar_of(entries), size)


def record(name: str = "a", **fields: Any) -> Record:
    """A record of a whole Windows browser whose values are made from ``name``."""
    value = sha256(name.encode())[:32]
    fields = {
        "observed_at": "2026-12-10T09:00:00.000Z",
        "retain_until": None,
        "origin": "visitor",
        "os": "windows",
        "full": True,
        "automation": False,
        "fingerprints": {"browserFP": value, "deviceFP": value, "networkFP": None},
        "algorithms": {
            "browserFP": "browser-fp-v1",
            "deviceFP": "device-fp-v2",
            "networkFP": "network-fp-v1",
        },
        "parts": {"browserFP": {"env.navigator": value}},
        "signals": dict.fromkeys(RECORDED_SIGNALS[:3], value),
        "rules": {"ua-vs-platform": "pass"},
        **fields,
    }
    return Record(**fields)


# ── A fake admin API ────────────────────────────────────────────────────────────────────────────


@dataclass
class Upload:
    sid: str
    based_on: str
    parts: dict[str, bytes]

    def document(self, name: str) -> Any:
        return json.loads(self.parts[name])


class FakeAdmin:
    """The admin API as docs/specs/server-api.md has it, with its state in plain sight.

    ``answers`` are answers that come before those of the API: a list, per ``"METHOD path"``, of
    ``(status, headers, body)``, each given once; with the header ``Cut``, the body ends in the
    middle. ``holds`` are events, per ``"METHOD path"``: the
    answer to a GET is ready, and a PUT is not looked at, until its event is set. ``trouble`` are
    statuses, per ``"METHOD path"``: what every such request gets while it is there. ``down`` is
    what every request gets while there is something. ``pause`` are the seconds an export takes.
    Between ``leave`` and ``back``, nothing listens at its address."""

    def __init__(self) -> None:
        self.lock = threading.Condition()
        self.bundles: dict[str, Bundle] = {}
        self.pending: dict[str, tuple[int, Bundle]] = {}
        self.networks: dict[str, str] = {}  # sid: the tag of its network, if the server gives one
        self.feed: list[dict[str, Any]] = []
        self.epoch = 1
        self.uploads: list[Upload] = []
        self.stats: list[dict[str, Any]] = []
        self.requests: list[tuple[str, str, dict[str, str], dict[str, str]]] = []
        self.answers: dict[str, list[tuple[int, dict[str, str], bytes]]] = {}
        self.times: dict[str, list[float]] = {}
        self.holds: dict[str, threading.Event] = {}
        self.trouble: dict[str, int] = {}
        self.down: tuple[int, dict[str, str], bytes] | None = None
        self.closed = False
        self.away = False
        self.seals = 0
        self.exported: dict[str, int] = {}
        self.pause = 0.0
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            disable_nagle_algorithm = True

            def log_message(self, *_: Any) -> None:
                pass

            def do_GET(self) -> None:
                outer._handle(self)

            do_PUT = do_GET

        class HTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

            def handle_error(self, *_: Any) -> None:
                pass

        self._listen = lambda port: HTTPServer(("127.0.0.1", port), Handler)
        self._server = self._listen(0)
        self.port = self._server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        self._kept: socket.socket | None = None
        threading.Thread(target=self._server.serve_forever, args=(0.02,), daemon=True).start()

    def close(self) -> None:
        with self.lock:
            self.closed = True
            self.lock.notify_all()  # nobody is left in a long poll
        if self._kept is not None:
            self._kept.close()
            return
        self._server.shutdown()
        self._server.server_close()

    def leave(self) -> None:
        """The server goes, as with its container: nothing listens at its address, and what was
        connected to it gets no answer."""
        with self.lock:
            self.away = True
            self.lock.notify_all()
        self._server.shutdown()
        self._server.server_close()
        # The port stays this server's: a socket that is bound and does not listen refuses too.
        self._kept = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._kept.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._kept.bind(("127.0.0.1", self.port))

    def back(self) -> None:
        """The server is at its address again."""
        assert self._kept is not None
        self._kept.close()
        self._kept = None
        self._server = self._listen(self.port)
        with self.lock:
            self.away = False
        threading.Thread(target=self._server.serve_forever, args=(0.02,), daemon=True).start()

    def __enter__(self) -> FakeAdmin:
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

    # What the capture server does.

    def seal(
        self, item: Bundle, *, contributes: bool = False, pending: bool = True, network: str = ""
    ) -> None:
        with self.lock:
            self.seals += 1
            self.bundles[item.sid] = item
            if network:
                self.networks[item.sid] = network
            if pending:
                self.pending[item.sid] = (self.seals, item)
            self._append(item.sid, "sealed", item.manifest, contributes)

    def contribute(self, sid: str, contributes: bool) -> None:
        with self.lock:
            self._append(sid, "contribution", self.bundles[sid].manifest, contributes)

    def delete(self, sid: str) -> None:
        with self.lock:
            self.bundles.pop(sid, None)
            self.pending.pop(sid, None)
            self._append(sid, "deleted", None, False)

    def lose_state(self) -> None:
        """A restart with in-memory state."""
        with self.lock:
            self.bundles.clear()
            self.pending.clear()
            self.feed.clear()
            self.epoch += 1
            self.lock.notify_all()

    def answer(self, request: str, status: int, body: bytes = b"", **headers: str) -> None:
        with self.lock:
            self.answers.setdefault(request, []).append(
                (status, {k.replace("_", "-"): v for k, v in headers.items()}, body)
            )

    def uploaded(self, sid: str) -> list[Upload]:
        with self.lock:
            return [upload for upload in self.uploads if upload.sid == sid]

    def asked(self, request: str) -> list[tuple[dict[str, str], dict[str, str]]]:
        """The query and headers of each request ``"METHOD path"``."""
        with self.lock:
            return [(q, h) for method, path, q, h in self.requests if f"{method} {path}" == request]

    def _append(self, sid: str, kind: str, manifest: str | None, contributes: bool) -> None:
        item = {"seq": len(self.feed) + 1, "sid": sid, "type": kind, "manifest": manifest}
        self.feed.append({**item, "contributes": contributes, "at": "2026-12-10T09:00:00.000Z"})
        self.lock.notify_all()

    # Its answers.

    def _handle(self, request: http.server.BaseHTTPRequestHandler) -> None:
        url = urlsplit(request.path)
        query = {name: values[0] for name, values in parse_qs(url.query).items()}
        headers = {name.lower(): value for name, value in request.headers.items()}
        body = request.rfile.read(int(headers.get("content-length", "0")))
        method = request.command
        with self.lock:
            planned = self.answers.get(f"{method} {url.path}")
            answer = planned.pop(0) if planned else None
            trouble = self.trouble.get(f"{method} {url.path}")
            if answer is None and trouble is not None:
                answer = problem(trouble, "internal")
            answer = self.down or answer
            hold = self.holds.get(f"{method} {url.path}")
            if answer is None and hold is not None and method == "GET":  # ready when it is seen
                answer = self._answer(method, url.path, query, headers, body)
            self.requests.append((method, url.path, query, headers))
            self.times.setdefault(f"{method} {url.path}", []).append(time.monotonic())
        if hold is not None and method == "PUT":
            hold.wait(30)
        status, extra, data = answer or self._answer(method, url.path, query, headers, body)
        if hold is not None:
            hold.wait(30)
        if "/bundles/" in url.path:
            time.sleep(self.pause)
        if status == 0 or self.away:  # the server goes away in the middle of it
            request.close_connection = True
            return
        cut = "Cut" in extra  # an answer that the server breaks off, as it does in chunks
        request.send_response(status)
        for name, value in extra.items():
            request.send_header(name, value)
        length = ("Transfer-Encoding", "chunked") if cut else ("Content-Length", str(len(data)))
        request.send_header(*length)
        request.end_headers()
        if cut:
            data = b"%x\r\n%s\r\n" % (len(data), data)
            request.close_connection = True
        request.wfile.write(data)

    def _answer(
        self,
        method: str,
        path: str,
        query: Mapping[str, str],
        headers: Mapping[str, str],
        body: bytes,
    ) -> tuple[int, dict[str, str], bytes]:
        if method == "GET" and path == "/admin/v1/analysis/pending":
            return self._long_poll(query, self._pending_page)
        if method == "GET" and path == "/admin/v1/bundles":
            return self._long_poll(query, self._feed_page)
        with self.lock:
            if method == "PUT" and path == "/admin/v1/stats":
                self.stats.append(json.loads(body))
                return 204, {}, b""
            match = re.fullmatch(r"/admin/v1/bundles/([^/]+)(/derived)?", path)
            item = self.bundles.get(match.group(1)) if match else None
            if match is None or item is None:
                return problem(404, "no-bundle")
            if match.group(2) is None:
                if item.size > int(query.get("maxBytes", item.size)):
                    return problem(413, "bundle-too-large")
                self.exported[item.sid] = self.exported.get(item.sid, 0) + 1
                names = {"Nunchi-Manifest": item.manifest, "Nunchi-Analysis-Inputs": item.inputs}
                return 200, names, item.tar
            if query["basedOn"] != item.manifest:
                return problem(409, "bundle-changed")
            self.uploads.append(
                Upload(item.sid, query["basedOn"], multipart(headers["content-type"], body))
            )
            waits = self.pending.get(item.sid)
            if waits is not None and waits[1].manifest == item.manifest:
                del self.pending[item.sid]
            sealed = replace(item, manifest=sha256(item.manifest.encode()))
            contributes = next(
                (i["contributes"] for i in reversed(self.feed) if i["sid"] == item.sid), False
            )
            self.seal(sealed, contributes=contributes, pending=False)
            return 200, {}, line({"manifest": sealed.manifest})

    def _long_poll(
        self,
        query: Mapping[str, str],
        page: Callable[[str, int], tuple[int, list[Any], str]],
    ) -> tuple[int, dict[str, str], bytes]:
        deadline = time.monotonic() + int(query.get("wait", "0"))
        with self.lock:
            while True:
                status, items, following = page(
                    query.get("after", ""), int(query.get("limit", "100"))
                )
                if status != 200:
                    return problem(status, "cursor-expired")
                left = deadline - time.monotonic()
                if items or left <= 0 or self.closed or self.away:
                    return 200, {}, line({"items": items, "next": following})
                self.lock.wait(left)

    def _pending_page(self, after: str, limit: int) -> tuple[int, list[Any], str]:
        behind = int(after or "0")
        waits = sorted(entry for entry in self.pending.values() if entry[0] > behind)[:limit]
        items = [
            {
                "sid": item.sid,
                "manifest": item.manifest,
                "inputs": item.inputs,
                "sealedAt": f"2026-12-10T09:00:00.{number:06}Z",
                **({"network": self.networks[item.sid]} if item.sid in self.networks else {}),
            }
            for number, item in waits
        ]
        return 200, items, str(waits[-1][0]) if waits else after

    def _feed_page(self, after: str, limit: int) -> tuple[int, list[Any], str]:
        epoch, _, seq = (after or f"{self.epoch}.0").partition(".")
        if int(epoch) != self.epoch:
            return 410, [], ""
        items = [item for item in self.feed if item["seq"] > int(seq)][:limit]
        return 200, items, f"{epoch}.{items[-1]['seq'] if items else seq}"


def problem(status: int, code: str) -> tuple[int, dict[str, str], bytes]:
    return status, {"Content-Type": "application/problem+json"}, line({"code": code})


def multipart(content_type: str, body: bytes) -> dict[str, bytes]:
    boundary = content_type.partition("boundary=")[2].encode()
    parts: dict[str, bytes] = {}
    for chunk in body.split(b"--" + boundary)[1:-1]:
        head, _, data = chunk.partition(b"\r\n\r\n")
        name = re.search(rb'name="([^"]+)"', head)
        assert name is not None
        parts[name.group(1).decode()] = data.removesuffix(b"\r\n")
    return parts


@contextlib.contextmanager
def working(url: str, scratch: Path, **settings: Any) -> Iterator[Worker]:
    """A worker at work on the admin API at ``url``, which is never idle for long, and counts the
    dataset anew for every visitor: how long it may keep a count depends on how long that took, and
    on the clock."""
    token = settings.pop("token", None)
    defaults = {"jobs": 1, "wait": 1.0, "again": 1.0, "work_dir": scratch / "work"}
    settings = {**defaults, "poll_pause": 0.02, "feed_pause": 0.02, **settings}
    worker = Worker(Settings(server=Server.at(url, token=token), **settings))
    thread = threading.Thread(target=worker.run)
    with (
        mock.patch.object(dataset_module, "_STALE_MAX", 0.0),
        mock.patch.object(service_module, "_TICK", 0.05),
    ):
        thread.start()
        try:
            yield worker
        finally:
            worker.stop()
            thread.join(30)
            assert not thread.is_alive(), "the worker did not stop"
            left = [path for path in (scratch / "work").rglob("*") if path.name != "lock"]
            assert not left, "the worker left files behind"


# ── The real capture server ─────────────────────────────────────────────────────────────────────


def build_server(directory: Path) -> Path | None:
    """The capture server's program, or ``None`` where no Go can build it."""
    go = shutil.which("go")
    if go is None:
        return None
    # The Go that is there: no test fetches another one.
    environment = {**os.environ, "GOTOOLCHAIN": "local", "GOFLAGS": "-mod=readonly"}
    module = REPOSITORY / "server"
    wanted = re.search(r"^go (\d+)\.(\d+)", (module / "go.mod").read_text("utf-8"), re.MULTILINE)
    found = subprocess.run(
        [go, "env", "GOVERSION"],
        cwd=module.parent.parent,
        env=environment,
        capture_output=True,
        text=True,
    )
    have = re.match(r"go(\d+)\.(\d+)", found.stdout)
    assert wanted is not None
    if have is None or tuple(map(int, have.groups())) < tuple(map(int, wanted.groups())):
        return None
    program = directory / ("nunchi-server.exe" if os.name == "nt" else "nunchi-server")
    subprocess.run(
        [go, "build", "-o", str(program), "./cmd/nunchi-server"],
        cwd=module,
        env=environment,
        check=True,
        timeout=600,
    )
    return program


class CaptureServer:
    """A running ``nunchi-server`` with in-memory state, on loopback addresses."""

    def __init__(self, program: Path, data: Path, *flags: str) -> None:
        loopback = "127.0.0.1:0"
        command = [str(program), "-listen", loopback, "-listen-plain", loopback]
        command += ["-admin-listen", loopback, "-data", str(data), "-syn-capture", "off"]
        command += ["-allowed-origins", DEMO, *flags]
        self.process = subprocess.Popen(
            command, stderr=subprocess.PIPE, text=True, encoding="utf-8"
        )
        self.log: list[str] = []
        self.port = self.admin_port = 0
        threading.Thread(target=self._read, daemon=True).start()
        eventually(lambda: self.port and self.admin_port, what="the server did not start")
        self.admin_url = f"http://127.0.0.1:{self.admin_port}"

    def _read(self) -> None:
        assert self.process.stderr is not None
        for text in self.process.stderr:
            self.log.append(text)
            with contextlib.suppress(ValueError):
                entry = json.loads(text)
                port = int(entry.get("addr", ":0").rpartition(":")[2])
                if entry["msg"].startswith("cleartext listener"):
                    self.port = port
                elif entry["msg"] == "admin listener":
                    self.admin_port = port

    def __enter__(self) -> CaptureServer:
        return self

    def __exit__(self, *_: Any) -> None:
        self.process.kill()
        self.process.wait(30)

    def admin(self, path: str) -> tuple[int, Any]:
        connection = http.client.HTTPConnection("127.0.0.1", self.admin_port, timeout=30)
        try:
            connection.request("GET", path)
            answer = connection.getresponse()
            return answer.status, json.loads(answer.read())
        finally:
            connection.close()


class Visitor:
    """A browser that visits the demo page."""

    def __init__(self, server: CaptureServer) -> None:
        self._port = server.port
        self._cookies: dict[str, str] = {}
        self.sid, self._nonce = "", ""

    def ask(self, method: str, path: str, body: Any = None) -> tuple[int, Any]:
        """The answer to a request. On a busy machine the server may find that its visitors take
        too much of its time, and ask for patience."""
        for _ in range(3):
            status, answer, patience = self._ask(method, path, body)
            if status != 429:
                break
            time.sleep(min(patience, 60))
        return status, answer

    def _ask(self, method: str, path: str, body: Any) -> tuple[int, Any, int]:
        connection = http.client.HTTPConnection("127.0.0.1", self._port, timeout=60)
        headers = {"Origin": DEMO, "Content-Type": "application/json"}
        if self._cookies:
            headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in self._cookies.items())
        try:
            data = None if body is None else json.dumps(body).encode()
            connection.request(method, path, data, headers)
            answer = connection.getresponse()
            for cookie in answer.headers.get_all("Set-Cookie", []):
                name, _, value = cookie.partition(";")[0].partition("=")
                self._cookies[name] = value
            text = answer.read()
            patience = int(answer.headers.get("Retry-After", "1"))
            return answer.status, json.loads(text) if text else None, patience
        finally:
            connection.close()

    def open(self) -> None:
        status, session = self.ask("POST", "/session", {})
        assert status == 200, session
        self.sid, self._nonce = session["sid"], session["nonce"]

    def collect(self, engine: str = "firefox", **changes: Any) -> None:
        """Sends what a lab browser collected, without the traces of the automation that ran it:
        automation is not counted among the visitors. ``changes`` replace members of the raw
        value of ``env.hardware``."""
        payload = json.loads((GOLDEN / engine / "payload.json").read_text("utf-8"))
        for signal in payload["signals"]:
            if signal["id"] == "env.hardware":
                signal["raw"].update(changes)
            if signal["id"] == "env.navigator":
                agent = signal["raw"]["userAgent"].replace("HeadlessChrome", "Chrome")
                signal["raw"].update(userAgent=agent, webdriver=False)
        for blob in payload["blobs"]:
            (file,) = (GOLDEN / engine / "blobs").glob(f"{blob['sha256']}.*")
            blob.update(encoding="base64", data=base64.b64encode(file.read_bytes()).decode())
        now = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
        payload.update(
            sid=self.sid,
            nonce=self._nonce,
            payloadId=str(uuid.uuid4()),
            attempt=1,
            mode="full",
            envDigest="0" * 64,
            sdk={"version": "0.0.0", "buildHash": "test"},
            registryVersion="0.3.0",
            consentLevel="T1",
            startedAt=now,
            finishedAt=now,
        )
        status, answer = self.ask("POST", "/collect", payload)
        assert status == 200, answer
        self._nonce = answer["nonce"]

    def report(self) -> dict[str, Any]:
        status, report = self.ask("GET", "/v1/report")
        assert status == 200, report
        return report

    def contribute(self, contribute: bool) -> None:
        status, answer = self.ask("PUT", "/v1/report/contribution", {"contribute": contribute})
        assert status == 200 and answer["contributing"] is contribute, answer

    def delete(self) -> None:
        status, answer = self.ask("DELETE", "/v1/report", {})
        assert status == 200, answer
