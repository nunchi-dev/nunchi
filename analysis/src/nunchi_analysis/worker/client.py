"""The admin API of the capture server, over the standard library's HTTP client.

Every answer is bounded before it is read, redirects are refused, proxies of the environment are
ignored (``http.client`` knows none) and certificates are always checked. Plain HTTP goes to a
loopback address only, with or without a token: what it carries is personal data.
"""

from __future__ import annotations

import contextlib
import http.client
import ipaddress
import json
import re
import secrets
import socket
import ssl
import time
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, BinaryIO, Final
from urllib.parse import quote, urlencode, urlsplit

__all__ = [
    "MAX_UPLOAD",
    "AdminClient",
    "ConfigError",
    "Export",
    "ExportFailed",
    "FeedItem",
    "Interrupted",
    "Page",
    "Pending",
    "Refused",
    "Server",
    "TooLarge",
    "Unavailable",
    "Unreachable",
    "Unwritable",
]

MAX_UPLOAD: Final = 32 * 1024 * 1024
"""The parts of one upload together (docs/specs/evidence-bundle.md, "One analysis")."""

_MAX_ANSWER: Final = 8 * 1024 * 1024
_MAX_RETRY_AFTER: Final = 300.0
_TIMEOUT: Final = 30.0
_EXPORT_TIME: Final = 120.0
_CHUNK: Final = 64 * 1024
_CODE: Final = re.compile(r"[a-z0-9-]{1,64}")
_DIGEST: Final = re.compile(r"[a-f0-9]{64}")
_TAG: Final = re.compile(r"[!-~]{1,64}")
_LOST: Final = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)


class ConfigError(ValueError):
    """Settings the worker does not start with."""


class Unavailable(Exception):
    """The server cannot answer now: no connection, a timeout, an overload, or an answer that is
    not one. ``retry_after`` is how long it asked to be left alone, in seconds."""

    def __init__(self, reason: str, retry_after: float | None = None) -> None:
        super().__init__(reason)
        self.retry_after = retry_after


class Unreachable(Unavailable):
    """No connection to the server could be made: nothing listens at its address, or nothing leads
    there. Every other ``Unavailable`` is the failure of something that took a connection."""


class Interrupted(Unavailable):
    """The server broke off in the middle of a bundle, as it does when it finds a file of it
    damaged. Whether it is there says the next request."""


class ExportFailed(Unavailable):
    """The server failed at a bundle (a 5xx): its storage is in trouble, or that one bundle."""


class Refused(Exception):
    """The server refused a request. ``code`` is the problem code it gave, or ``""``."""

    def __init__(self, status: int, code: str = "") -> None:
        super().__init__(f"{status} {code}".strip())
        self.status = status
        self.code = code


class TooLarge(Exception):
    """A bundle is larger than the limit."""


class Unwritable(Exception):
    """The file that a bundle goes to cannot be written: not the server's doing."""

    def __init__(self, errno: int | None) -> None:
        super().__init__("the file of a bundle cannot be written")
        self.errno = errno


def _loopback(host: str) -> bool:
    try:
        address = ipaddress.ip_address(host.partition("%")[0])
    except ValueError:
        return False
    mapped = getattr(address, "ipv4_mapped", None)
    return (mapped or address).is_loopback


@dataclass(frozen=True, slots=True)
class Server:
    """Where the admin listener is, and how the worker proves itself to it."""

    secure: bool
    host: str
    port: int
    prefix: str = ""
    token: str | None = field(default=None, repr=False)
    tls: ssl.SSLContext | None = field(default=None, repr=False)

    @classmethod
    def at(
        cls,
        url: str,
        *,
        token: str | None = None,
        ca_file: str | Path | None = None,
        client_cert: str | Path | None = None,
        client_key: str | Path | None = None,
    ) -> Server:
        """The server at ``url``. Raises ``ConfigError`` for one the worker does not talk to."""
        try:
            parts = urlsplit(url)
            port = parts.port
        except ValueError:
            raise ConfigError("the admin URL is malformed") from None
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise ConfigError("the admin URL must be http://host:port or https://host:port")
        if parts.username is not None or parts.password is not None:
            raise ConfigError("the admin URL must hold no credentials")
        if parts.query or parts.fragment:
            raise ConfigError("the admin URL must have no query and no fragment")
        secure = parts.scheme == "https"
        host = parts.hostname
        if not secure:
            if host != "localhost" and not _loopback(host):
                raise ConfigError("plain HTTP goes to a loopback address only: use https")
            if ca_file or client_cert or client_key:
                raise ConfigError("a CA and client certificates need an https URL")
        if client_key and not client_cert:
            raise ConfigError("a client key needs a client certificate")
        if token is not None and not re.fullmatch(r"[\x21-\x7e]+", token):
            raise ConfigError("the token must be printable ASCII without spaces")
        tls = None
        if secure:
            try:
                tls = ssl.create_default_context(cafile=str(ca_file) if ca_file else None)
                if client_cert:
                    tls.load_cert_chain(str(client_cert), str(client_key) if client_key else None)
            except (OSError, ValueError) as error:
                raise ConfigError(f"the certificates cannot be read: {error}") from None
        return cls(
            secure=secure,
            host=host,
            port=port or (443 if secure else 80),
            prefix=parts.path.rstrip("/"),
            token=token,
            tls=tls,
        )


class _Connection(http.client.HTTPConnection):
    """A connection that tells a server it cannot reach (``Unreachable``) from one that it
    reached, and that fails at something later."""

    def connect(self) -> None:
        try:
            super().connect()
        except OSError as error:
            raise Unreachable(f"no connection ({type(error).__name__})") from None


class _SecureConnection(http.client.HTTPSConnection, _Connection):
    """``HTTPSConnection.connect`` connects through ``_Connection.connect``, which comes after it
    in the order of the classes, and starts TLS itself: a handshake that fails is the failure of a
    server that was reached."""


class _LoopbackConnection(_Connection):
    """A cleartext connection that says nothing unless its peer is on the loopback interface,
    whatever the server's name resolved to."""

    def connect(self) -> None:
        super().connect()
        if not _loopback(self.sock.getpeername()[0]):
            self.close()
            raise Unreachable("the server's name does not resolve to a loopback address")


@dataclass(frozen=True, slots=True)
class Pending:
    """A session on the pending list. ``network`` is the server's tag of the network that started
    it, the same for all the sessions of that network, or empty when the server gives none. It is
    for taking the networks in turn, and for nothing else: no log and no document holds it."""

    sid: str
    manifest: str
    inputs: str
    sealed_at: str
    network: str = ""


@dataclass(frozen=True, slots=True)
class FeedItem:
    """An entry of the bundle feed."""

    sid: str
    type: str
    manifest: str | None
    contributes: bool


@dataclass(frozen=True, slots=True)
class Page:
    """A page of the pending list or of the feed, and the cursor behind it."""

    items: tuple[Any, ...]
    next: str


@dataclass(frozen=True, slots=True)
class Export:
    """What the server said of the bundle it exported: the digests of its manifest and of its
    analysis inputs."""

    manifest: str
    inputs: str


def _retry_after(value: str | None) -> float | None:
    """The seconds of a ``Retry-After`` header, which is a number or a date."""
    if value is None:
        return None
    try:
        if re.fullmatch(r"[0-9]{1,9}", value.strip()):
            seconds = float(value)
        else:
            at = parsedate_to_datetime(value)
            if at.tzinfo is None:
                at = at.replace(tzinfo=UTC)
            seconds = (at - datetime.now(UTC)).total_seconds()
    except (ValueError, TypeError, OverflowError):
        return None
    return min(max(seconds, 0.0), _MAX_RETRY_AFTER)


def _problem(status: int, retry_after: str | None, body: bytes) -> Exception:
    """The exception for an answer that is no success."""
    code = ""
    with contextlib.suppress(ValueError, RecursionError):
        document = json.loads(body)
        found = document.get("code") if isinstance(document, dict) else None
        if isinstance(found, str) and _CODE.fullmatch(found):
            code = found
    if status in (429, 502, 503, 504):
        return Unavailable(f"{status} {code}".strip(), _retry_after(retry_after))
    return Refused(status, code)


def _document(data: bytes) -> dict[str, Any]:
    try:
        document = json.loads(data)
    except (ValueError, RecursionError):
        raise Unavailable("the server's answer is not JSON") from None
    if not isinstance(document, dict):
        raise Unavailable("the server's answer is not a JSON object")
    return document


def _text(item: Any, name: str) -> str:
    value = item.get(name) if isinstance(item, dict) else None
    if not isinstance(value, str) or not 0 < len(value) <= 256:
        raise Unavailable(f"the server's answer has no {name}")
    return value


def _pending(item: Any) -> Pending:
    return Pending(
        sid=_text(item, "sid"),
        manifest=_text(item, "manifest"),
        inputs=_text(item, "inputs"),
        sealed_at=_text(item, "sealedAt"),
        network=_tag(item),
    )


def _tag(item: dict[str, Any]) -> str:
    """The network tag of an item of the pending list, which need not have one."""
    if "network" not in item:
        return ""
    tag = item["network"]
    if not isinstance(tag, str) or not _TAG.fullmatch(tag):
        raise Unavailable("the server's answer has a malformed network tag")
    return tag


def _feed_item(item: Any) -> FeedItem:
    sid, kind = _text(item, "sid"), _text(item, "type")
    manifest, contributes = item.get("manifest"), item.get("contributes")
    if not isinstance(contributes, bool) or not isinstance(manifest, (str, type(None))):
        raise Unavailable("the server's answer has a malformed feed item")
    return FeedItem(sid=sid, type=kind, manifest=manifest, contributes=contributes)


def _multipart(parts: Mapping[str, bytes]) -> tuple[bytes, str]:
    boundary = secrets.token_hex(24)
    chunks: list[bytes] = []
    for name, data in parts.items():
        head = f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'
        chunks += [head.encode("ascii"), data, b"\r\n"]
    chunks.append(f"--{boundary}--\r\n".encode("ascii"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


class AdminClient:
    """One connection to the admin API, kept open between requests. It is for one thread, but for
    ``abort``, which ends the request that thread is in."""

    def __init__(self, server: Server) -> None:
        self._server = server
        self._connection: http.client.HTTPConnection | None = None
        self._aborted = False

    def pending(self, after: str, *, limit: int, wait: float) -> Page:
        """``GET /admin/v1/analysis/pending``: what waits after the cursor ``after``."""
        return self._page("/admin/v1/analysis/pending", after, limit, wait, _pending)

    def feed(self, after: str, *, limit: int, wait: float) -> Page:
        """``GET /admin/v1/bundles``: the bundle feed after the cursor ``after``."""
        return self._page("/admin/v1/bundles", after, limit, wait, _feed_item)

    def export(self, sid: str, to: BinaryIO, *, limit: int) -> Export:
        """``GET /admin/v1/bundles/{sid}``: writes the bundle's tar to ``to``. ``TooLarge`` when
        it holds more than ``limit`` bytes, which the server says before it reads any of them, and
        ``Unwritable`` when ``to`` does not take them."""
        deadline = time.monotonic() + _EXPORT_TIME
        path, query = f"/admin/v1/bundles/{quote(sid, safe='')}", {"maxBytes": str(limit)}
        with self._answering("GET", path, query, fresh=True) as answer:
            if answer.status != 200:
                body = answer.read(_MAX_ANSWER)
                if answer.status == 413:
                    raise TooLarge(f"a bundle of more than {limit} bytes")
                problem = _problem(answer.status, answer.getheader("Retry-After"), body)
                if isinstance(problem, Refused) and problem.status >= 500:
                    raise ExportFailed(str(problem))
                raise problem
            manifest = answer.getheader("Nunchi-Manifest") or ""
            inputs = answer.getheader("Nunchi-Analysis-Inputs") or ""
            if not _DIGEST.fullmatch(manifest) or not _DIGEST.fullmatch(inputs):
                raise Unavailable("the export names no manifest")
            size = 0
            while chunk := self._piece(answer):
                size += len(chunk)
                if size > limit:
                    raise TooLarge(f"a bundle of more than {limit} bytes")
                if time.monotonic() > deadline:
                    raise Unavailable("the export takes too long")
                try:
                    to.write(chunk)
                except OSError as error:
                    raise Unwritable(error.errno) from None
        return Export(manifest=manifest, inputs=inputs)

    @staticmethod
    def _piece(answer: http.client.HTTPResponse) -> bytes:
        try:
            return answer.read(_CHUNK)
        except (http.client.IncompleteRead, *_LOST) as error:
            raise Interrupted(f"half an answer ({type(error).__name__})") from None

    def upload(self, sid: str, based_on: str, parts: Mapping[str, bytes]) -> str:
        """``PUT /admin/v1/bundles/{sid}/derived``: hands over the analysis of the bundle with
        the manifest ``based_on``. Returns the digest of the manifest that holds it."""
        body, content_type = _multipart(parts)
        answer = self._call(
            "PUT",
            f"/admin/v1/bundles/{quote(sid, safe='')}/derived",
            {"basedOn": based_on},
            body=body,
            content_type=content_type,
            timeout=_EXPORT_TIME,
            fresh=True,
        )
        return _text(_document(answer), "manifest")

    def put_stats(self, document: bytes) -> None:
        """``PUT /admin/v1/stats``: stores a report-statistics document."""
        self._call("PUT", "/admin/v1/stats", body=document, content_type="application/json")

    def abort(self) -> None:
        """Ends the request under way and refuses every other."""
        self._aborted = True
        connection = self._connection
        sock = connection.sock if connection is not None else None
        if sock is not None:
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)

    def close(self) -> None:
        self._aborted = True
        self._drop()

    def _page(
        self, path: str, after: str, limit: int, wait: float, parse: Callable[[Any], Any]
    ) -> Page:
        query = {"limit": str(limit), "wait": str(int(wait))}
        if after:
            query["after"] = after
        document = _document(self._call("GET", path, query, timeout=wait + _TIMEOUT))
        items, following = document.get("items"), document.get("next")
        if not isinstance(items, list):
            raise Unavailable("the server's answer has no items")
        if not isinstance(following, str) or len(following) > 1024:
            raise Unavailable("the server's answer has no cursor")
        return Page(items=tuple(parse(item) for item in items), next=following)

    def _call(
        self,
        method: str,
        path: str,
        query: Mapping[str, str] | None = None,
        *,
        body: bytes | None = None,
        content_type: str | None = None,
        timeout: float = _TIMEOUT,
        fresh: bool = False,
    ) -> bytes:
        sent = self._answering(method, path, query, body, content_type, timeout, fresh=fresh)
        with sent as answer:
            data = answer.read(_MAX_ANSWER + 1)
            if len(data) > _MAX_ANSWER:
                raise Unavailable("the server's answer is too large")
            if not 200 <= answer.status < 300:
                raise _problem(answer.status, answer.getheader("Retry-After"), data)
            return data

    @contextlib.contextmanager
    def _answering(
        self,
        method: str,
        path: str,
        query: Mapping[str, str] | None = None,
        body: bytes | None = None,
        content_type: str | None = None,
        timeout: float = _TIMEOUT,
        *,
        fresh: bool = False,
    ) -> Iterator[http.client.HTTPResponse]:
        """The answer to a request. The connection is kept when the answer was read to its end.

        A request that is lost on a connection that was kept is sent again. One that concerns a
        bundle goes on a ``fresh`` one: the server may have gone down with it."""
        if fresh:
            self._drop()
        try:
            answer = self._send(method, path, query, body, content_type, timeout)
            yield answer
            if answer.will_close or not answer.isclosed():
                self._drop()
        except (OSError, http.client.HTTPException) as error:
            self._drop()
            raise Unavailable(f"no answer ({type(error).__name__})") from None
        except BaseException:
            self._drop()
            raise

    def _send(
        self,
        method: str,
        path: str,
        query: Mapping[str, str] | None,
        body: bytes | None,
        content_type: str | None,
        timeout: float,
    ) -> http.client.HTTPResponse:
        target = self._server.prefix + path + (f"?{urlencode(query)}" if query else "")
        headers = {"Accept": "*/*", "User-Agent": "nunchi-analysis-worker"}
        if content_type is not None:
            headers["Content-Type"] = content_type
        if self._server.token is not None:
            headers["Authorization"] = f"Bearer {self._server.token}"
        while True:
            if self._aborted:
                raise Unavailable("the worker stops")
            connection = self._connection
            kept = connection is not None and connection.sock is not None
            if connection is None:
                connection = self._connection = self._connect()
            connection.timeout = timeout
            if connection.sock is not None:
                connection.sock.settimeout(timeout)
            try:
                # A server that refuses a request may answer before it has read all of it, and
                # close the connection: its answer says why.
                with contextlib.suppress(*_LOST):
                    connection.request(method, target, body=body, headers=headers)
                return connection.getresponse()
            except (*_LOST, http.client.ResponseNotReady):
                # The server had closed an idle connection (http.client.RemoteDisconnected is a
                # ConnectionResetError). Every request here may be repeated.
                self._drop()
                if not kept:
                    raise

    def _connect(self) -> http.client.HTTPConnection:
        host, port = self._server.host, self._server.port
        if self._server.tls is not None:
            return _SecureConnection(host, port, context=self._server.tls)
        return _LoopbackConnection(host, port)

    def _drop(self) -> None:
        connection, self._connection = self._connection, None
        if connection is not None:
            with contextlib.suppress(OSError):
                connection.close()
