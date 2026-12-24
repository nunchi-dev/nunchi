"""Bundle archives: ``.tar`` and ``.tar.zst`` (``docs/specs/evidence-bundle.md``, "Layout").

The capture server exports a bundle as a deterministic tar archive (``bundle.WriteTar``: entries
sorted by path with the manifest first, mtime 0, uid and gid 0, mode 0644), and the specification
stores it compressed with zstd as ``.tar.zst``. Readers unpack an archive into a scratch directory
and check it there exactly as a directory bundle, so an archive passes or fails ``nunchi verify``
for the same reasons as the directory it holds.

Unpacking trusts nothing in the archive: only regular files and directories are taken, a member
name must be a relative path without ``.`` or ``..`` parts, backslashes or a drive, no two members
may name the same path or paths that differ only in letter case, and the bytes taken are bounded
per member and in total, so that neither a hostile archive nor a decompression bomb can write
outside the scratch directory or fill the disk.
"""

from __future__ import annotations

import io
import os
import re
import sys
import tarfile
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO

__all__ = [
    "ARCHIVE_SUFFIXES",
    "MAX_ARCHIVE_BYTES",
    "MAX_MEMBER_BYTES",
    "ArchiveError",
    "archive_kind",
    "extract",
    "write_archive",
]

ARCHIVE_SUFFIXES = (".tar.zst", ".tar")
# A bundle file holds at most 64 MiB (JSON documents and network captures) or 16 MiB (client
# blobs): no member of a bundle archive may hold more. MAX_ARCHIVE_BYTES bounds a whole archive,
# unpacked; the --max-bytes option of nunchi verify, recompute, diff and replay raises it for
# larger lab bundles.
MAX_MEMBER_BYTES = 64 * 1024 * 1024
MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024
MAX_MEMBERS = 1_000_000
# The level the capture server's tooling uses; the archive's bytes depend on the zstd library
# version too, so archives are compared by the bundle they hold (its Merkle root), never by digest.
ZSTD_LEVEL = 19
_MEMBER_NAME = re.compile(r"^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$")


class ArchiveError(ValueError):
    """Raised for archives that cannot hold a bundle: unsafe members, too large, not tar."""


def archive_kind(path: str | Path) -> str | None:
    """``"tar.zst"`` or ``"tar"`` for a path named like a bundle archive, else ``None``."""
    name = Path(path).name.lower()
    for suffix in ARCHIVE_SUFFIXES:
        if name.endswith(suffix) and len(name) > len(suffix):
            return suffix[1:]
    return None


def _zstd_module():  # pragma: no cover - which one depends on the Python version
    if sys.version_info >= (3, 14):
        from compression import zstd  # type: ignore[import-not-found]

        return "stdlib", zstd
    try:
        import zstandard
    except ImportError as error:
        raise ArchiveError(
            ".tar.zst archives need the zstandard package on Python < 3.14 (uv sync installs it)"
        ) from error
    return "zstandard", zstandard


@contextmanager
def _decompressed(path: Path) -> Iterator[BinaryIO]:
    with path.open("rb") as raw:
        flavour, module = _zstd_module()
        if flavour == "stdlib":
            with module.ZstdFile(raw, "rb") as stream:
                yield stream
        else:
            # max_window_size bounds the decoder's memory whatever the frame header asks for.
            reader = module.ZstdDecompressor(max_window_size=1 << 27).stream_reader(
                raw, read_across_frames=True
            )
            with reader:
                yield reader


@contextmanager
def _open_tar(path: Path, kind: str) -> Iterator[tarfile.TarFile]:
    try:
        if kind == "tar":
            with tarfile.open(path, mode="r:") as archive:
                yield archive
        else:
            with _decompressed(path) as stream, tarfile.open(fileobj=stream, mode="r|") as archive:
                yield archive
    except tarfile.TarError as error:
        raise ArchiveError(f"{path}: not a tar archive ({error})") from error
    except ArchiveError:
        raise
    except Exception as error:
        # zstandard.ZstdError (and compression.zstd.ZstdError) for a stream that is not zstd.
        if "zstd" in type(error).__name__.lower() or "zstd" in type(error).__module__.lower():
            raise ArchiveError(f"{path}: not a zstd stream ({error})") from error
        raise


def _member_path(member: tarfile.TarInfo) -> str | None:
    """The member's relative path, or ``None`` for a directory entry; raises for unsafe ones."""
    name = member.name
    if name.startswith("./"):
        name = name[2:]
    name = name.rstrip("/") if member.isdir() else name
    if member.isdir():
        if name in {"", "."}:
            return None
        if not _MEMBER_NAME.match(name) or any(part in {".", ".."} for part in name.split("/")):
            raise ArchiveError(f"unsafe directory name {member.name!r}")
        return None
    if not member.isreg():
        raise ArchiveError(f"{member.name!r} is not a regular file (type {member.type!r})")
    if not _MEMBER_NAME.match(name) or any(part in {".", ".."} for part in name.split("/")):
        raise ArchiveError(f"unsafe member name {member.name!r}")
    return name


def extract(
    path: str | Path,
    destination: str | Path,
    *,
    max_bytes: int = MAX_ARCHIVE_BYTES,
    max_member_bytes: int = MAX_MEMBER_BYTES,
) -> list[str]:
    """Unpacks a bundle archive into the empty directory ``destination``.

    Returns the member paths in archive order. Raises :class:`ArchiveError` for anything that is
    not a safe bundle archive; nothing is left half-written outside ``destination``.
    """
    source = Path(path)
    kind = archive_kind(source)
    if kind is None:
        raise ArchiveError(f"{source}: not a .tar or .tar.zst file name")
    root = Path(destination)
    root.mkdir(parents=True, exist_ok=True)
    if any(root.iterdir()):
        raise ArchiveError(f"{root} is not empty")
    seen: dict[str, str] = {}
    directories: set[str] = set()
    taken = 0
    with _open_tar(source, kind) as archive:
        for count, member in enumerate(archive, start=1):
            if count > MAX_MEMBERS:
                raise ArchiveError(f"{source}: more than {MAX_MEMBERS} members")
            relative = _member_path(member)
            if relative is None:
                continue
            folded = relative.casefold()
            if folded in seen:
                kind_of = "twice" if seen[folded] == relative else f"as {seen[folded]!r} too"
                raise ArchiveError(f"{source}: {relative!r} appears {kind_of}")
            if folded in directories:
                raise ArchiveError(f"{source}: {relative!r} is also a directory of other members")
            parents = folded.split("/")[:-1]
            for depth in range(1, len(parents) + 1):
                prefix = "/".join(parents[:depth])
                if prefix in seen:
                    raise ArchiveError(f"{source}: {relative!r} lies under the file {prefix!r}")
                directories.add(prefix)
            seen[folded] = relative
            if member.size > max_member_bytes:
                raise ArchiveError(
                    f"{source}: {relative} holds {member.size} bytes, more than a bundle file may"
                )
            taken += member.size
            if taken > max_bytes:
                raise ArchiveError(f"{source}: more than {max_bytes} bytes unpacked")
            target = root.joinpath(*relative.split("/"))
            target.parent.mkdir(parents=True, exist_ok=True)
            handle = archive.extractfile(member)
            if handle is None:  # pragma: no cover - regular members always have data
                raise ArchiveError(f"{source}: {relative} has no data")
            with handle, target.open("xb") as out:
                left = member.size
                while left:
                    chunk = handle.read(min(1 << 20, left))
                    if not chunk:
                        raise ArchiveError(f"{source}: {relative} is cut short")
                    out.write(chunk)
                    left -= len(chunk)
    return list(seen.values())


def _tar_bytes(entries: Iterable[tuple[str, bytes]]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as archive:
        for name, data in entries:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            info.mtime = 0
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            info.type = tarfile.REGTYPE
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def write_archive(entries: Iterable[tuple[str, bytes]], destination: str | Path) -> Path:
    """Writes ``entries`` (manifest first, then the files in path order) as a deterministic
    archive: ``.tar`` or ``.tar.zst`` by the destination's name. The destination must not exist.
    """
    target = Path(destination)
    kind = archive_kind(target)
    if kind is None:
        raise ArchiveError(f"{target}: name a .tar or .tar.zst file")
    if target.exists():
        raise ArchiveError(f"{target} already exists")
    data = _tar_bytes(entries)
    if kind == "tar.zst":
        flavour, module = _zstd_module()
        if flavour == "stdlib":  # pragma: no cover - Python 3.14+
            data = module.compress(data, level=ZSTD_LEVEL)
        else:
            data = module.ZstdCompressor(level=ZSTD_LEVEL, write_content_size=True).compress(data)
    partial = target.with_name(target.name + ".partial")
    try:
        partial.write_bytes(data)
        os.replace(partial, target)
    finally:
        if partial.exists():
            partial.unlink()
    return target
