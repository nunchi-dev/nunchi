"""Bundle archives: .tar and .tar.zst read like the directory they hold, unsafe ones refused."""

import io
import shutil
import tarfile
from pathlib import Path

import pytest
import zstandard
from conftest import REPO_ROOT

from nunchi_repro.archive import ArchiveError, archive_kind, extract
from nunchi_repro.assemble import reingest
from nunchi_repro.bundle import MANIFEST, Bundle, BundleError
from nunchi_repro.cli import main
from nunchi_repro.diff import diff_bundles

LAB = REPO_ROOT / "repro" / "fixtures" / "bundles" / "lab-chromium-segments"


def go_style_tar(root: Path) -> bytes:
    """The archive bundle.WriteTar writes: manifest first, files sorted, mtime 0, PAX."""
    names = [
        MANIFEST,
        *sorted(
            p.relative_to(root).as_posix()
            for p in root.rglob("*")
            if p.is_file() and p.name != MANIFEST
        ),
    ]
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as archive:
        for name in names:
            data = (root / name).read_bytes()
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), 0o644, 0
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def zst(data: bytes) -> bytes:
    return zstandard.ZstdCompressor(level=3).compress(data)


@pytest.mark.parametrize("suffix", [".tar", ".tar.zst"])
def test_an_archive_verifies_like_its_directory(tmp_path: Path, suffix: str) -> None:
    data = go_style_tar(LAB)
    archive = tmp_path / f"bundle{suffix}"
    archive.write_bytes(zst(data) if suffix == ".tar.zst" else data)
    directory = Bundle.open(LAB).verify()
    with Bundle.open(archive) as bundle:
        assert bundle.source == archive
        report = bundle.verify()
        assert report.ok and report.merkle_root == directory.merkle_root
        assert report.files == directory.files
        assert diff_bundles(Bundle.open(LAB), bundle).identical
        scratch = bundle.root
    assert not scratch.exists()  # close() removed the unpacked copy


def test_the_cli_reads_archives(tmp_path: Path, capsys) -> None:
    archive = tmp_path / "lab.tar.zst"
    archive.write_bytes(zst(go_style_tar(LAB)))
    assert main(["verify", str(archive)]) == 0
    assert capsys.readouterr().out.startswith("ok:")
    assert main(["diff", str(LAB), str(archive)]) == 0
    assert main(["replay", "--bundle", str(archive)]) == 0


def test_max_bytes_bounds_what_an_archive_may_unpack(tmp_path: Path, capsys) -> None:
    # The 4 GiB default can be raised for a large lab bundle, or lowered.
    archive = tmp_path / "lab.tar.zst"
    archive.write_bytes(zst(go_style_tar(LAB)))
    for command in (["verify"], ["diff", str(LAB)], ["replay", "--bundle"]):
        assert main([command[0], "--max-bytes", "10", *command[1:], str(archive)]) == 2
        assert "bytes unpacked" in capsys.readouterr().err
    assert main(["verify", "--max-bytes", str(1 << 40), str(archive)]) == 0
    with pytest.raises(SystemExit):
        main(["verify", "--max-bytes", "0", str(archive)])


def test_a_tampered_archive_fails_verification(tmp_path: Path) -> None:
    copy = tmp_path / "copy"
    shutil.copytree(LAB, copy)
    signals = copy / "client" / "signals.jsonl"
    signals.write_bytes(signals.read_bytes().replace(b"Linux", b"Linuz", 1))
    archive = tmp_path / "bundle.tar.zst"
    archive.write_bytes(zst(go_style_tar(copy)))
    with Bundle.open(archive) as bundle:
        report = bundle.verify()
    assert not report.ok
    assert any(problem.path == "client/signals.jsonl" for problem in report.problems)


def test_written_archives_round_trip_and_are_deterministic(tmp_path: Path) -> None:
    with Bundle.open(LAB) as stored:
        writer = reingest(stored)
    first = writer.write(tmp_path / "a.tar.zst")
    second = writer.write(tmp_path / "b.tar.zst")
    assert (tmp_path / "a.tar.zst").read_bytes() == (tmp_path / "b.tar.zst").read_bytes()
    assert first.verify().ok
    assert first.manifest == writer.manifest()
    plain = writer.write(tmp_path / "c.tar")
    with tarfile.open(tmp_path / "c.tar") as archive:
        members = archive.getmembers()
    assert members[0].name == MANIFEST
    assert [m.name for m in members[1:]] == sorted(m.name for m in members[1:])
    assert all(m.mtime == 0 and m.uid == 0 and m.gid == 0 and m.mode == 0o644 for m in members)
    assert plain.verify().merkle_root == first.verify().merkle_root
    second.close()
    with pytest.raises(BundleError, match="already exists"):
        writer.write(tmp_path / "a.tar.zst")


def archive_with(tmp_path: Path, members: list[tarfile.TarInfo], data: dict[str, bytes]) -> Path:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as archive:
        for member in members:
            payload = data.get(member.name, b"")
            if member.isreg():
                member.size = len(payload)
            archive.addfile(member, io.BytesIO(payload) if member.isreg() else None)
    path = tmp_path / "evil.tar"
    path.write_bytes(buffer.getvalue())
    return path


def regular(name: str) -> tarfile.TarInfo:
    return tarfile.TarInfo(name)


def link(name: str, target: str, kind: bytes = tarfile.SYMTYPE) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name)
    info.type, info.linkname = kind, target
    return info


@pytest.mark.parametrize(
    ("members", "message"),
    [
        ([regular("../escape")], "unsafe member name"),
        ([regular("/etc/passwd")], "unsafe member name"),
        ([regular("client/a\\b")], "unsafe member name"),
        ([regular("client/./a")], "unsafe member name"),
        ([link("client/x", "/etc/passwd")], "not a regular file"),
        ([link("client/x", "manifest.json", tarfile.LNKTYPE)], "not a regular file"),
        ([regular("client/a"), regular("client/a")], "appears twice"),
        ([regular("client/A"), regular("client/a")], "as 'client/A' too"),
        ([regular("client"), regular("client/a")], "lies under the file"),
        ([regular("client/a/b"), regular("client/a")], "also a directory"),
    ],
)
def test_unsafe_archives_are_refused(tmp_path: Path, members, message: str) -> None:
    path = archive_with(tmp_path, members, {})
    out = tmp_path / "out"
    with pytest.raises(ArchiveError, match=message):
        extract(path, out)
    assert not (tmp_path / "escape").exists()
    with pytest.raises(BundleError, match=message):
        Bundle.open(path)


def test_archives_are_bounded(tmp_path: Path) -> None:
    path = archive_with(
        tmp_path,
        [regular("client/a"), regular("client/b")],
        {"client/a": b"x" * 10, "client/b": b"y" * 10},
    )
    with pytest.raises(ArchiveError, match="more than 15 bytes unpacked"):
        extract(path, tmp_path / "one", max_bytes=15)
    with pytest.raises(ArchiveError, match="more than a bundle file may"):
        extract(path, tmp_path / "two", max_member_bytes=5)
    # A zstd bomb is cut off by the same bound, while it is decompressed.
    bomb = tmp_path / "bomb.tar.zst"
    big = tarfile.TarInfo("client/zeros")
    big.size = 1 << 26
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        archive.addfile(big, io.BytesIO(bytes(big.size)))
    bomb.write_bytes(zst(buffer.getvalue()))
    assert bomb.stat().st_size < 1 << 16
    with pytest.raises(ArchiveError, match="more than a bundle file may"):
        extract(bomb, tmp_path / "three", max_member_bytes=1 << 20)


def test_not_an_archive(tmp_path: Path) -> None:
    junk = tmp_path / "junk.tar.zst"
    junk.write_bytes(b"not zstd at all")
    with pytest.raises(BundleError, match=r"zstd|tar"):
        Bundle.open(junk)
    empty = tmp_path / "empty.tar"
    with tarfile.open(empty, "w"):
        pass
    with pytest.raises(BundleError, match=r"holds no manifest\.json"):
        Bundle.open(empty)
    with pytest.raises(BundleError, match="no such archive"):
        Bundle.open(tmp_path / "missing.tar.zst")
    assert archive_kind("x.TAR.ZST") == "tar.zst"
    assert archive_kind("x.tar") == "tar"
    assert archive_kind(".tar") is None
    assert archive_kind("x.zst") is None
