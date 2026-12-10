import base64
import hashlib
import io
import tarfile
from pathlib import Path

import pytest
from conftest import REPO_ROOT

from nunchi_repro.probes import ProbeError, ScriptProbe, verify_integrity

SPEC = {
    "name": "example",
    "package": "example-lib",
    "version": "1.2.3",
    "license": "MIT",
    "tarball": "https://registry.npmjs.org/example-lib/-/example-lib-1.2.3.tgz",
    "integrity": "",
    "file": "dist/lib.esm.js",
    "format": "esm",
    "run": "return mod.value;",
}


def tarball(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name, data in files.items():
            info = tarfile.TarInfo(f"package/{name}")
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def integrity(data: bytes) -> str:
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()


class FakeResponse(io.BytesIO):
    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


def test_integrity_is_verified() -> None:
    verify_integrity(b"abc", integrity(b"abc"))
    with pytest.raises(ProbeError, match="mismatch"):
        verify_integrity(b"abd", integrity(b"abc"))
    with pytest.raises(ProbeError, match="unsupported"):
        verify_integrity(b"abc", "md5-xyz")


def test_fetch_verifies_caches_and_extracts(tmp_path: Path) -> None:
    data = tarball({"dist/lib.esm.js": b"export const value = 1;\n", "README.md": b"x"})
    probe = ScriptProbe.from_dict(SPEC | {"integrity": integrity(data)})
    calls: list[str] = []

    def opener(url: str) -> FakeResponse:
        calls.append(url)
        return FakeResponse(data)

    cached = probe.fetch(tmp_path / "cache", opener=opener)
    probe.fetch(tmp_path / "cache", opener=opener)
    assert calls == [SPEC["tarball"]]
    served = probe.extract(cached, tmp_path / "vendor")
    assert served.read_bytes() == b"export const value = 1;\n"
    assert probe.job()["url"] == "/vendor/example/1.2.3/lib.esm.js"


def test_tampered_downloads_are_rejected(tmp_path: Path) -> None:
    data = tarball({"dist/lib.esm.js": b"export const value = 1;\n"})
    probe = ScriptProbe.from_dict(SPEC | {"integrity": integrity(data)})
    with pytest.raises(ProbeError, match="mismatch"):
        probe.fetch(tmp_path, opener=lambda url: FakeResponse(data + b"!"))
    assert not list(tmp_path.iterdir())


def test_specs_are_validated() -> None:
    with pytest.raises(ProbeError, match="npm registry"):
        ScriptProbe.from_dict(
            SPEC | {"integrity": "sha512-x", "tarball": "https://cdn.example/x.tgz"}
        )
    with pytest.raises(ProbeError, match="relative path"):
        ScriptProbe.from_dict(SPEC | {"integrity": "sha512-x", "file": "../escape.js"})
    with pytest.raises(ProbeError, match="globalName"):
        ScriptProbe.from_dict(SPEC | {"integrity": "sha512-x", "format": "classic"})
    with pytest.raises(ProbeError, match="misses integrity"):
        ScriptProbe.from_dict(SPEC)


def test_repository_probe_specs_load() -> None:
    specs = sorted((REPO_ROOT / "repro" / "probes").glob("*.yaml"))
    assert specs, "repro/probes/ holds at least one probe"
    for spec in specs:
        probe = ScriptProbe.load(spec)
        assert probe.integrity.startswith("sha512-")
        assert probe.license == "MIT"
