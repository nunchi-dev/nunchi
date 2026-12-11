"""The tar of a bundle: what is unpacked, and everything that is refused."""

from __future__ import annotations

import io
import json
import tarfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from worker_support import (
    REPOSITORY,
    Bundle,
    bundle,
    line,
    manifest_of,
    session_files,
    sha256,
    tar_of,
)

from nunchi_analysis.worker import bundletar
from nunchi_analysis.worker.bundletar import BundleRejected, manifest_root, unpack

SID = "s_0123456789"
BLOB = b"\x89PNG"
CAPTURE = b"\x16\x03\x01"


def files() -> dict[str, bytes]:
    return {
        **session_files(),
        f"client/blobs/{sha256(BLOB)}.png": BLOB,
        "network/tls-clienthello.bin": CAPTURE,
        "derived/fingerprints.json": b"{}\n",
    }


def unpacked(tmp_path: Path, item: Bundle, **options: Any) -> Path:
    archive, target = tmp_path / "bundle.tar", tmp_path / "bundle"
    archive.write_bytes(item.tar)
    options = {"session_id": SID, "manifest_digest": item.manifest, "max_bytes": 2**20, **options}
    unpack(archive, target, **options)
    return target


def refusal(tmp_path: Path, item: Bundle, **options: Any) -> str:
    with pytest.raises(BundleRejected) as caught:
        unpacked(tmp_path, item, **options)
    return caught.value.code


def packed(manifest: dict[str, Any], content: dict[str, bytes]) -> Bundle:
    """A bundle whose tar holds ``content``, whatever its manifest says."""
    text = line(manifest)
    return Bundle(SID, sha256(text), "", tar_of([("manifest.json", text), *content.items()]))


def members(item: Bundle, extra: list[tuple[tarfile.TarInfo, bytes]]) -> Bundle:
    """The bundle with further tar entries."""
    out = io.BytesIO(item.tar)
    with tarfile.open(fileobj=out, mode="a", format=tarfile.PAX_FORMAT) as tar:
        for info, data in extra:
            tar.addfile(info, io.BytesIO(data))
    return Bundle(item.sid, item.manifest, "", out.getvalue())


def test_a_bundle_is_unpacked_without_what_analysis_does_not_read(tmp_path: Path) -> None:
    target = unpacked(tmp_path, bundle(SID, files()))
    found = {path.relative_to(target).as_posix() for path in target.rglob("*") if path.is_file()}
    left_out = {"network/tls-clienthello.bin", "derived/fingerprints.json"}
    assert found == {"manifest.json", *files()} - left_out
    for name in found - {"manifest.json"}:
        assert (target / name).read_bytes() == files()[name]


def test_the_merkle_root_is_the_one_of_the_spec() -> None:
    """The lab bundle was sealed by the reproducibility tools, and is verified by the server's."""
    folder = REPOSITORY / "repro" / "fixtures" / "bundles" / "lab-chromium-segments"
    manifest = json.loads((folder / "manifest.json").read_text("utf-8"))
    assert manifest_root(manifest) == manifest["merkleRoot"]


@pytest.mark.parametrize(
    "path",
    [
        "/etc/passwd",
        "../evil",
        "client/../../evil",
        "client//signals.jsonl",
        "client/./signals.jsonl",
        "client/.hidden",
        "client\\signals.jsonl",
        "C:/evil",
        "manifest.json",
        "elsewhere/file",
        "client",
        "client/a/b/c/d/e/f",
        "client/payloads/../x.json",
        "client/payloads/evil.json",
        "client/blobs/evil.png",
        f"client/blobs/{'0' * 64}.PNG",
        "network/" + "x" * 200,
        "network/a\nb",
        "network/b\N{LATIN SMALL LETTER E WITH ACUTE}",
    ],
)
def test_a_bad_name_is_refused(tmp_path: Path, path: str) -> None:
    content = {**session_files(), path: b"x"}
    assert refusal(tmp_path, packed(manifest_of(SID, content), content)) == "bad-path"
    assert not (tmp_path / "evil").exists()


def test_names_that_differ_by_case_are_refused(tmp_path: Path) -> None:
    content = {"network/a.bin": b"x", "network/A.bin": b"y"}
    assert refusal(tmp_path, packed(manifest_of(SID, content), content)) == "duplicate-path"


@pytest.mark.parametrize(
    ("kind", "code"),
    [
        (tarfile.SYMTYPE, "not-a-file"),
        (tarfile.LNKTYPE, "not-a-file"),
        (tarfile.CHRTYPE, "not-a-file"),
        (tarfile.BLKTYPE, "not-a-file"),
        (tarfile.FIFOTYPE, "not-a-file"),
        (tarfile.DIRTYPE, "not-a-file"),
        (tarfile.CONTTYPE, "not-a-file"),
    ],
)
def test_what_is_not_a_plain_file_is_refused(tmp_path: Path, kind: bytes, code: str) -> None:
    content = files()
    item = bundle(SID, content)
    info = tarfile.TarInfo("network/tls-clienthello.bin")
    info.type, info.linkname = kind, "/etc/passwd"
    entries = [("manifest.json", line(manifest_of(SID, content)))]
    item = members(Bundle(SID, item.manifest, "", tar_of(entries)), [(info, b"")])
    assert refusal(tmp_path, item) == code


def test_a_sparse_file_is_refused(tmp_path: Path) -> None:
    """Its size in the archive says nothing of how much reading it gives."""
    item = bundle(SID, files())
    info = tarfile.TarInfo("network/tls-clienthello.bin")
    info.size = len(CAPTURE)
    sparse = {"GNU.sparse.major": "0", "GNU.sparse.minor": "1", "GNU.sparse.map": "0,3"}
    info.pax_headers = {**sparse, "GNU.sparse.size": str(2**40)}
    entries = [("manifest.json", line(manifest_of(SID, files())))]
    item = members(Bundle(SID, item.manifest, "", tar_of(entries)), [(info, CAPTURE)])
    assert refusal(tmp_path, item) == "not-a-file"


def test_the_digests_are_verified(tmp_path: Path) -> None:
    content = files()
    manifest = manifest_of(SID, content)
    for name in content:
        changed = bytes([content[name][0] ^ 1]) + content[name][1:]
        assert refusal(tmp_path, packed(manifest, {**content, name: changed})) == "file-digest"
        (tmp_path / "bundle").rename(tmp_path / f"refused-{sha256(name.encode())}")


def test_the_manifest_is_verified(tmp_path: Path) -> None:
    item = bundle(SID, files())
    assert refusal(tmp_path, item, manifest_digest="0" * 64) == "manifest-digest"


@pytest.mark.parametrize(
    "change",
    [
        lambda m: m.update(retainUntil="2099-12-31T00:00:00.000Z"),
        lambda m: m.update(merkleRoot="0" * 64),
        lambda m: m.pop("merkleRoot"),
        lambda m: m["files"][0].update(role="network-raw"),
        lambda m: m["segments"].clear(),
    ],
)
def test_the_merkle_root_covers_the_whole_manifest(
    tmp_path: Path, change: Callable[[dict[str, Any]], Any]
) -> None:
    manifest = manifest_of(SID, files())
    change(manifest)
    assert refusal(tmp_path, packed(manifest, files())) == "merkle-root"


@pytest.mark.parametrize(
    ("change", "code"),
    [
        (lambda m: m.update(files="all of them"), "manifest-shape"),
        (lambda m: m["files"].append("one"), "manifest-shape"),
        (lambda m: m["files"][0].update(sha256="A" * 64), "manifest-shape"),
        (lambda m: m["files"][0].update(bytes=-1), "manifest-shape"),
        (lambda m: m["files"][0].update(bytes=True), "manifest-shape"),
        (lambda m: m["files"][0].update(bytes=1.5), "manifest-shape"),
        (lambda m: m["files"][0].update(path=None), "bad-path"),
        (lambda m: m["files"].append(m["files"][0]), "duplicate-path"),
        (lambda m: m.update(sessionId="s_another000"), "other-session"),
    ],
)
def test_a_malformed_manifest_is_refused(
    tmp_path: Path, change: Callable[[dict[str, Any]], Any], code: str
) -> None:
    manifest = manifest_of(SID, files())
    change(manifest)
    assert refusal(tmp_path, packed(manifest, files())) == code


@pytest.mark.parametrize("text", [b"", b"[]", b"{", b'{"a":1,"a":2}', b"[" * 100_000, b"\xff"])
def test_a_manifest_that_is_no_manifest_is_refused(tmp_path: Path, text: bytes) -> None:
    item = Bundle(SID, sha256(text), "", tar_of([("manifest.json", text)]))
    assert refusal(tmp_path, item).startswith("manifest-")


def test_the_files_of_the_manifest_are_all_there_and_no_others(tmp_path: Path) -> None:
    content = files()
    manifest = manifest_of(SID, content)
    missing = dict(list(content.items())[:-1])
    assert refusal(tmp_path / "a", packed(manifest, missing)) == "missing-file"
    other = {**content, "network/other.bin": b"x"}
    assert refusal(tmp_path / "b", packed(manifest, other)) == "unlisted-file"
    name = "network/tls-clienthello.bin"
    info = tarfile.TarInfo(name)
    info.size = len(CAPTURE)
    twice = members(bundle(SID, content), [(info, CAPTURE)])
    assert refusal(tmp_path / "c", twice) == "unlisted-file"
    longer = {**content, name: CAPTURE + b"x"}
    assert refusal(tmp_path / "d", packed(manifest, longer)) == "file-size"


@pytest.fixture(autouse=True)
def _folders(tmp_path: Path) -> None:
    for name in "abcd":
        (tmp_path / name).mkdir()


def test_the_bytes_are_bounded_before_they_are_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    big = {"network/big.bin": b"x" * 4096}
    item = bundle(SID, big)
    assert refusal(tmp_path / "a", item, max_bytes=4095) == "too-large"
    assert (unpacked(tmp_path / "b", item, max_bytes=4096) / "manifest.json").exists()
    # A manifest may claim what no archive of this size holds.
    manifest = manifest_of(SID, {})
    entry = {"path": "network/x.bin", "sha256": "0" * 64, "bytes": 2**60, "role": "network-raw"}
    manifest["files"] = [entry]
    assert refusal(tmp_path / "c", packed(manifest, {})) == "too-large"
    monkeypatch.setattr(bundletar, "MAX_MANIFEST", 16)
    assert refusal(tmp_path / "d", item) == "no-manifest"


def test_the_files_are_bounded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(bundletar, "MAX_ENTRIES", 3)
    three = {f"network/{n}.bin": b"" for n in range(3)}
    unpacked(tmp_path / "a", bundle(SID, three))
    four = {**three, "network/3.bin": b""}
    assert refusal(tmp_path / "b", bundle(SID, four)) == "too-many-files"


def test_the_manifest_comes_first(tmp_path: Path) -> None:
    content = files()
    text = line(manifest_of(SID, content))
    entries = [*content.items(), ("manifest.json", text)]
    item = Bundle(SID, sha256(text), "", tar_of(entries))
    assert refusal(tmp_path / "a", item) == "no-manifest"
    assert refusal(tmp_path / "b", Bundle(SID, "", "", tar_of([]))) == "no-manifest"


def test_what_is_no_tar_is_refused(tmp_path: Path) -> None:
    item = bundle(SID, files())
    for folder, data in zip("abc", [b"", b"x" * 4096, item.tar[: len(item.tar) // 2]], strict=True):
        code = refusal(tmp_path / folder, Bundle(SID, item.manifest, "", data))
        assert code in ("bad-tar", "truncated", "missing-file", "no-manifest")


def test_a_chain_of_extended_headers_is_refused(tmp_path: Path) -> None:
    """tarfile follows one by recursion."""
    header = tarfile.TarInfo("x")
    header.type = tarfile.XHDTYPE
    chain = header.tobuf(tarfile.USTAR_FORMAT) * 20_000
    assert refusal(tmp_path, Bundle(SID, "", "", chain)) == "bad-tar"


def test_a_header_that_claims_too_much_is_refused(tmp_path: Path) -> None:
    header = tarfile.TarInfo("manifest.json")
    header.size = 2**60
    data = header.tobuf(tarfile.GNU_FORMAT)
    assert refusal(tmp_path, Bundle(SID, "", "", data)) == "no-manifest"
