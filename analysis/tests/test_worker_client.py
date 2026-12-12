"""The admin API client: whom it talks to, and what it makes of the answers."""

from __future__ import annotations

import errno
import http.server
import io
import shutil
import ssl
import subprocess
import sys
import threading
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from pathlib import Path

import pytest
from worker_support import FakeAdmin, bundle, line

from nunchi_analysis.worker import client as client_module
from nunchi_analysis.worker.client import (
    AdminClient,
    ConfigError,
    Refused,
    Server,
    TooLarge,
    Unavailable,
    Unreachable,
    Unwritable,
)

TOKEN = "correct-horse-battery-staple-0123456789"
SID = "s_0123456789"


@pytest.fixture
def api() -> Iterator[FakeAdmin]:
    with FakeAdmin() as fake:
        yield fake


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:9000",
        "http://127.9.9.9:9000",
        "http://localhost:9000/",
        "http://[::1]:9000",
        "http://[::ffff:127.0.0.1]:9000",
        "https://capture.example",
    ],
)
def test_servers_that_the_worker_talks_to(url: str) -> None:
    for token in (None, TOKEN):
        assert Server.at(url, token=token).token == token


@pytest.mark.parametrize(
    "url",
    [
        "http://capture.example:9000",
        "http://10.0.0.1:9000",
        "http://0.0.0.0:9000",
        "http://[::]:9000",
        "http://localhost.example:9000",
        "http://127.0.0.1.example:9000",
        "http://user:secret@127.0.0.1:9000",
        "http://127.0.0.1:9000?x=y",
        "http://127.0.0.1:port",
        "ftp://127.0.0.1",
        "127.0.0.1:9000",
        "",
    ],
)
def test_servers_that_the_worker_does_not_talk_to(url: str) -> None:
    """Above all plain HTTP beyond the loopback interface, with a token or without."""
    for token in (None, TOKEN):
        with pytest.raises(ConfigError) as caught:
            Server.at(url, token=token)
        assert "secret" not in str(caught.value) and TOKEN not in str(caught.value)


def test_a_name_that_is_not_loopback_after_all_hears_nothing(
    api: FakeAdmin, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(client_module, "_loopback", lambda host: host == "localhost")
    with pytest.raises(Unreachable):
        AdminClient(Server.at(f"http://localhost:{api.port}", token=TOKEN)).feed(
            "", limit=1, wait=0
        )
    assert not api.requests


@pytest.mark.parametrize("token", ["two words", "line\nfeed", "caf\N{LATIN SMALL LETTER E}́"])
def test_a_token_that_cannot_be_sent_is_refused(token: str) -> None:
    with pytest.raises(ConfigError):
        Server.at("http://127.0.0.1:1", token=token)


def test_the_token_is_sent_and_shown_nowhere(api: FakeAdmin) -> None:
    server = Server.at(api.url, token=TOKEN)
    assert TOKEN not in repr(server)
    AdminClient(server).pending("", limit=1, wait=0)
    ((_, headers),) = api.asked("GET /admin/v1/analysis/pending")
    assert headers["authorization"] == f"Bearer {TOKEN}"
    AdminClient(Server.at(api.url)).feed("", limit=1, wait=0)
    ((_, headers),) = api.asked("GET /admin/v1/bundles")
    assert "authorization" not in headers


def test_lists_are_read_page_by_page(api: FakeAdmin) -> None:
    client = AdminClient(Server.at(api.url))
    for number in range(3):
        api.seal(bundle(f"{SID}{number}"), contributes=number == 1)
    first = client.pending("", limit=2, wait=0)
    rest = client.pending(first.next, limit=2, wait=0)
    assert [item.sid for item in (*first.items, *rest.items)] == [f"{SID}{n}" for n in range(3)]
    assert not client.pending(rest.next, limit=2, wait=0).items
    feed = client.feed("", limit=10, wait=0)
    assert [(item.sid, item.contributes) for item in feed.items] == [
        (f"{SID}{n}", n == 1) for n in range(3)
    ]
    assert len({headers["host"] for _, _, _, headers in api.requests}) == 1


def test_a_bundle_is_exported_up_to_a_limit(api: FakeAdmin) -> None:
    client = AdminClient(Server.at(api.url))
    item = bundle(SID)
    api.seal(item)
    to = io.BytesIO()
    export = client.export(SID, to, limit=len(item.tar))
    assert (export.manifest, export.inputs, to.getvalue()) == (item.manifest, item.inputs, item.tar)
    to = io.BytesIO()
    with pytest.raises(TooLarge):  # says the server
        client.export(SID, to, limit=item.size - 1)
    assert not to.getvalue() and api.exported == {SID: 1}
    with pytest.raises(TooLarge):  # it did not, for the tar is larger than what is in it
        client.export(SID, io.BytesIO(), limit=len(item.tar) - 1)
    assert client.export(SID, io.BytesIO(), limit=len(item.tar)) == export  # on a new connection
    sizes = [len(item.tar), item.size - 1, len(item.tar) - 1, len(item.tar)]
    asked = [query for query, _ in api.asked(f"GET /admin/v1/bundles/{SID}")]
    assert asked == [{"maxBytes": str(size)} for size in sizes]


def test_what_concerns_a_bundle_is_asked_for_once(api: FakeAdmin) -> None:
    """Also when the connection was kept, and is lost: the server may have gone down with it."""
    client = AdminClient(Server.at(api.url))
    item = bundle(SID)
    api.seal(item)
    feed = "GET /admin/v1/bundles"
    for request, ask in (
        (f"{feed}/{SID}", lambda: client.export(SID, io.BytesIO(), limit=10**9)),
        (f"PUT /admin/v1/bundles/{SID}/derived", lambda: client.upload(SID, item.manifest, {})),
    ):
        client.feed("", limit=1, wait=0)
        api.answer(request, 0)
        with pytest.raises(Unavailable):
            ask()
        assert len(api.asked(request)) == 1
    client.feed("", limit=1, wait=0)
    api.answer(feed, 0)
    client.feed("", limit=1, wait=0)  # anything else is asked for again
    assert len(api.asked(feed)) == 2 + 1 + 2


def test_a_file_that_cannot_be_written_is_not_the_servers_fault(api: FakeAdmin) -> None:
    client = AdminClient(Server.at(api.url))
    api.seal(bundle(SID))

    class Full(io.BytesIO):
        def write(self, data: object) -> int:
            raise OSError(errno.ENOSPC, "No space left on device")

    with pytest.raises(Unwritable) as caught:
        client.export(SID, Full(), limit=10**9)
    assert caught.value.errno == errno.ENOSPC
    client.export(SID, io.BytesIO(), limit=10**9)


def test_an_analysis_is_uploaded(api: FakeAdmin) -> None:
    client = AdminClient(Server.at(api.url))
    item = bundle(SID)
    api.seal(item)
    parts = {"derived/fingerprints.json": b'{"a":"\r\n--x"}\n', "index/uniqueness.json": b"null\n"}
    sealed = client.upload(SID, item.manifest, parts)
    (upload,) = api.uploads
    assert upload.parts == parts and upload.based_on == item.manifest
    assert api.bundles[SID].manifest == sealed
    with pytest.raises(Refused) as caught:
        client.upload(SID, item.manifest, parts)
    assert (caught.value.status, caught.value.code) == (409, "bundle-changed")


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409, 410, 413, 421, 422, 500])
def test_a_refusal_has_its_status_and_code(api: FakeAdmin, status: int) -> None:
    api.answer("GET /admin/v1/bundles", status, line({"code": "some-code", "detail": "secret"}))
    with pytest.raises(Refused) as caught:
        AdminClient(Server.at(api.url)).feed("", limit=1, wait=0)
    assert (caught.value.status, caught.value.code) == (status, "some-code")
    assert "secret" not in str(caught.value)


def test_a_redirect_is_not_followed(api: FakeAdmin) -> None:
    with FakeAdmin() as elsewhere:
        for status in (301, 302, 307, 308):
            api.answer(
                "GET /admin/v1/bundles", status, Location=f"{elsewhere.url}/admin/v1/bundles"
            )
            with pytest.raises(Refused) as caught:
                AdminClient(Server.at(api.url, token=TOKEN)).feed("", limit=1, wait=0)
            assert caught.value.status == status
        assert not elsewhere.requests


@pytest.mark.parametrize("status", [429, 502, 503, 504])
@pytest.mark.parametrize(
    ("header", "seconds"),
    [("7", 7), ("0", 0), ("86400", 300), ("soon", None), ("-1", None), (None, None)],
)
def test_an_overload_says_when_to_come_again(
    api: FakeAdmin, status: int, header: str | None, seconds: float | None
) -> None:
    api.answer("GET /admin/v1/bundles", status, **({"Retry_After": header} if header else {}))
    with pytest.raises(Unavailable) as caught:
        AdminClient(Server.at(api.url)).feed("", limit=1, wait=0)
    assert caught.value.retry_after == seconds
    assert not isinstance(caught.value, Unreachable)


def test_an_overload_may_give_a_date(api: FakeAdmin) -> None:
    at = format_datetime(datetime.now(UTC) + timedelta(seconds=60), usegmt=True)
    api.answer("GET /admin/v1/bundles", 503, Retry_After=at)
    with pytest.raises(Unavailable) as caught:
        AdminClient(Server.at(api.url)).feed("", limit=1, wait=0)
    assert caught.value.retry_after is not None and 50 < caught.value.retry_after <= 60


@pytest.mark.parametrize(
    "body",
    [
        b"",
        b"<html>",
        b"[]",
        b"{}",
        b'{"items":[],"next":null}',
        b'{"items":{},"next":""}',
        b'{"items":[{}],"next":""}',
        b'{"items":[{"sid":"","type":"x","manifest":null,"contributes":true}],"next":""}',
        b'{"items":[{"sid":"s","type":"x","manifest":1,"contributes":true}],"next":""}',
        b'{"items":[{"sid":"s","type":"x","manifest":null,"contributes":1}],"next":""}',
        b"[" * 100_000,
    ],
)
def test_an_answer_that_is_none_is_no_answer(api: FakeAdmin, body: bytes) -> None:
    api.answer("GET /admin/v1/bundles", 200, body)
    with pytest.raises(Unavailable):
        AdminClient(Server.at(api.url)).feed("", limit=1, wait=0)


def test_an_answer_is_bounded(api: FakeAdmin, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(client_module, "_MAX_ANSWER", 100)
    api.answer("GET /admin/v1/bundles", 200, b" " * 101)
    with pytest.raises(Unavailable):
        AdminClient(Server.at(api.url)).feed("", limit=1, wait=0)


def test_an_export_that_names_no_manifest_is_none(api: FakeAdmin) -> None:
    api.answer(f"GET /admin/v1/bundles/{SID}", 200, b"tar")
    with pytest.raises(Unavailable):
        AdminClient(Server.at(api.url)).export(SID, io.BytesIO(), limit=100)


def test_a_connection_that_the_server_closed_is_replaced(api: FakeAdmin) -> None:
    client = AdminClient(Server.at(api.url))
    client.feed("", limit=1, wait=0)
    api.answer("GET /admin/v1/bundles", 0)  # it closes the connection instead of answering
    assert client.feed("", limit=1, wait=0).items == ()
    assert len(api.asked("GET /admin/v1/bundles")) == 3


def test_a_server_that_is_not_there_is_unreachable(api: FakeAdmin) -> None:
    client = AdminClient(Server.at(api.url))
    client.feed("", limit=1, wait=0)
    api.leave()  # also for the connection that was kept
    for _ in range(2):
        with pytest.raises(Unreachable) as caught:
            client.feed("", limit=1, wait=0)
        assert caught.value.retry_after is None
        assert str(caught.value) == "no connection (ConnectionRefusedError)"
    api.back()
    assert client.feed("", limit=1, wait=0).items == ()


@pytest.mark.parametrize("does", ["closes the connection", "does not answer in time"])
def test_a_server_that_took_the_connection_was_reached(
    api: FakeAdmin, monkeypatch: pytest.MonkeyPatch, does: str
) -> None:
    """Whatever it does then: ``Unreachable`` is for the server that is away."""
    late = threading.Event()
    if does == "closes the connection":
        api.down = 0, {}, b""
    else:
        monkeypatch.setattr(client_module, "_TIMEOUT", 0.3)
        api.holds = {"GET /admin/v1/bundles": late}
    try:
        with pytest.raises(Unavailable) as caught:
            AdminClient(Server.at(api.url)).feed("", limit=1, wait=0)
    finally:
        late.set()
    assert not isinstance(caught.value, Unreachable)
    assert str(caught.value).startswith("no answer (")


@pytest.mark.skipif(sys.platform == "win32", reason="Windows does not end it")
def test_a_request_can_be_ended_from_another_thread(api: FakeAdmin) -> None:
    client = AdminClient(Server.at(api.url))
    threading.Timer(0.3, client.abort).start()
    started = datetime.now()
    with pytest.raises(Unavailable):
        client.feed("", limit=1, wait=20)
    assert datetime.now() - started < timedelta(seconds=10)
    with pytest.raises(Unavailable):
        client.feed("", limit=1, wait=0)


# ── TLS ─────────────────────────────────────────────────────────────────────────────────────────


class Certificates:
    """A CA with a server's and a client's certificate, and another CA."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder
        for ca in ("ca", "other"):
            subject = ["-subj", f"/CN=Test {ca}", "-addext", "basicConstraints=critical,CA:TRUE"]
            subject += ["-addext", "keyUsage=critical,keyCertSign"]
            self._openssl(["req", "-x509", *self._new_key(ca), *subject, "-out", f"{ca}.pem"])
        for name in ("server", "client"):
            (folder / "extensions").write_text(
                "subjectAltName=IP:127.0.0.1\n"
                "subjectKeyIdentifier=hash\n"
                "authorityKeyIdentifier=keyid\n"  # Python 3.13 wants what RFC 5280 says
            )
            subject = ["-subj", f"/CN={name}", "-out", "request"]
            self._openssl(["req", "-new", *self._new_key(name), *subject])
            sign = ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial"]
            extensions = ["-extfile", "extensions", "-days", "2"]
            self._openssl(
                ["x509", "-req", "-in", "request", *sign, *extensions, "-out", f"{name}.pem"]
            )

    @staticmethod
    def _new_key(name: str) -> list[str]:
        key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"]
        return [*key, "-nodes", "-keyout", f"{name}.key"]

    def _openssl(self, arguments: list[str]) -> None:
        openssl = shutil.which("openssl")
        if openssl is None:
            pytest.skip("no openssl")
        done = subprocess.run(
            [openssl, *arguments], cwd=self.folder, capture_output=True, text=True
        )
        assert done.returncode == 0, done.stderr

    def file(self, name: str) -> Path:
        return self.folder / name


@pytest.fixture(scope="module")
def certificates(tmp_path_factory: pytest.TempPathFactory) -> Certificates:
    return Certificates(tmp_path_factory.mktemp("certificates"))


@pytest.fixture(params=[False, True], ids=["tls", "mutual tls"])
def tls_api(
    request: pytest.FixtureRequest, certificates: Certificates
) -> Iterator[tuple[FakeAdmin, bool]]:
    with FakeAdmin() as fake:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certificates.file("server.pem"), certificates.file("server.key"))
        if request.param:
            context.load_verify_locations(certificates.file("ca.pem"))
            context.verify_mode = ssl.CERT_REQUIRED
        inner: http.server.HTTPServer = fake._server
        # The handshake belongs to the connection's thread: a client may break it off.
        inner.socket = context.wrap_socket(
            inner.socket, server_side=True, do_handshake_on_connect=False
        )
        fake.url = fake.url.replace("http:", "https:")
        yield fake, request.param


def test_certificates_are_checked(
    tls_api: tuple[FakeAdmin, bool], certificates: Certificates
) -> None:
    fake, mutual = tls_api
    own = {
        "client_cert": certificates.file("client.pem"),
        "client_key": certificates.file("client.key"),
    }
    good = Server.at(fake.url, token=TOKEN, ca_file=certificates.file("ca.pem"), **own)
    assert AdminClient(good).feed("", limit=1, wait=0).items == ()
    ((_, headers),) = fake.asked("GET /admin/v1/bundles")
    assert headers["authorization"] == f"Bearer {TOKEN}"
    refused = [
        Server.at(fake.url, token=TOKEN, **own),  # the system's CAs
        Server.at(fake.url, token=TOKEN, ca_file=certificates.file("other.pem"), **own),
        Server.at(
            fake.url.replace("127.0.0.1", "localhost"),  # not a name of the certificate
            token=TOKEN,
            ca_file=certificates.file("ca.pem"),
            **own,
        ),
    ]
    if mutual:
        refused.append(Server.at(fake.url, token=TOKEN, ca_file=certificates.file("ca.pem")))
    for server in refused:
        with pytest.raises(Unavailable) as caught:
            AdminClient(server).feed("", limit=1, wait=0)
        assert not isinstance(caught.value, Unreachable)  # the handshake failed: it is there
    assert len(fake.requests) == 1
    fake.close()
    with pytest.raises(Unreachable):
        AdminClient(good).feed("", limit=1, wait=0)


def test_certificates_that_cannot_be_read_are_refused(tmp_path: Path) -> None:
    with pytest.raises(ConfigError):
        Server.at("https://127.0.0.1", ca_file=tmp_path / "none.pem")
    with pytest.raises(ConfigError):
        Server.at("https://127.0.0.1", client_key=tmp_path / "key.pem")
    with pytest.raises(ConfigError):  # it would not be used
        Server.at("http://127.0.0.1", ca_file=tmp_path / "ca.pem")
