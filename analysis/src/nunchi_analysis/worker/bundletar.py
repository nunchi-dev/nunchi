"""An exported bundle: a tar from outside, unpacked and checked against its manifest.

Clients decide most of what a bundle holds, so the tar is untrusted. ``unpack`` reads it once, as
a stream, and never lets ``tarfile`` write: it makes every file itself.

- The first entry is ``manifest.json``. Its digest is the one the server named, and its Merkle
  root is the root of what it states (docs/specs/evidence-bundle.md, "Merkle root").
- Every other entry is a regular file that the manifest lists, once, with the size and the
  SHA-256 it lists. Links, devices, directories and sparse files are refused, and so is any other
  name, which covers absolute paths, ``..`` and names that differ only by their letter case.
- The entries are bounded in number and in bytes, before they are read.
- Only the files that analysis reads are written, under names of this module's own patterns. The
  others (packet captures, derived documents) are hashed and left out.

The signature of the Merkle root is not checked: the standard library has no Ed25519.
"""

from __future__ import annotations

import hashlib
import re
import tarfile
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any, BinaryIO, Final

from nunchi_analysis.canonical import canonical_bytes
from nunchi_analysis.evidence import MAX_BUNDLE_FILE_BYTES, read_json

__all__ = [
    "MANIFEST",
    "BundleRejected",
    "has_payload",
    "manifest_root",
    "merkle_root",
    "terms",
    "unpack",
]

MANIFEST: Final = "manifest.json"
MAX_ENTRIES: Final = 20_000
"""More files than the capture server can seal: 8,192 uploads (``missingBlobs``), 64 payloads and
the captures of 128 connections with 32 each."""
MAX_MANIFEST: Final = 16 * 1024 * 1024
MAX_BLOB: Final = 16 * 1024 * 1024
"""One uploaded blob (docs/specs/collect-payload.md, "Limits")."""

_CHUNK: Final = 256 * 1024
_DIGEST: Final = re.compile(r"[a-f0-9]{64}")
_PATH: Final = re.compile(r"(?:client|network|derived)(?:/[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}){1,4}")
_WANTED: Final = re.compile(
    r"client/signals\.jsonl"
    r"|client/payloads/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json"
    r"|client/blobs/[0-9a-f]{64}\.[a-z0-9]{1,8}"
    r"|network/(?:signals|css-probes)\.jsonl"
    r"|network/dropped\.json"
    r"|derived/network\.json"
)
"""The files analysis reads."""
_FOLDERS: Final = ("client/payloads/", "client/blobs/")
"""The folders that analysis lists: a name in them that is none of the above is refused."""


class BundleRejected(Exception):
    """The bundle is not one. ``code`` says why, in a word that holds nothing of the bundle."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True, slots=True)
class _Entry:
    sha256: str
    size: int


def merkle_root(leaves: Iterable[tuple[str, str]]) -> str:
    """The Merkle root over ``(path, SHA-256 in hex)`` leaves."""
    level = [
        hashlib.sha256(b"\x00" + path.encode("utf-8") + b"\x00" + bytes.fromhex(digest)).digest()
        for path, digest in sorted(leaves, key=lambda leaf: leaf[0].encode("utf-8"))
    ]
    while len(level) > 1:
        parents = [
            hashlib.sha256(b"\x01" + level[i] + level[i + 1]).digest()
            for i in range(0, len(level) - 1, 2)
        ]
        if len(level) % 2:
            parents.append(level[-1])
        level = parents
    return level[0].hex()


def manifest_root(manifest: Mapping[str, Any]) -> str:
    """A bundle's Merkle root: one leaf per file, and the manifest's other fields as one more."""
    fields = {k: v for k, v in manifest.items() if k not in ("merkleRoot", "signature")}
    leaves = [(entry["path"], entry["sha256"]) for entry in manifest["files"]]
    return merkle_root([*leaves, (MANIFEST, hashlib.sha256(canonical_bytes(fields)).hexdigest())])


def _read(source: IO[bytes], size: int) -> bytes:
    chunks: list[bytes] = []
    while size:
        chunk = source.read(min(size, _CHUNK))
        if not chunk:
            raise BundleRejected("truncated")
        chunks.append(chunk)
        size -= len(chunk)
    return b"".join(chunks)


def _listed(data: bytes, session_id: str, max_bytes: int) -> dict[str, _Entry]:
    """The files that ``manifest.json`` lists."""
    try:
        manifest = read_json(data)
    except ValueError:
        raise BundleRejected("manifest-json") from None
    if not isinstance(manifest, dict) or not isinstance(manifest.get("files"), list):
        raise BundleRejected("manifest-shape")
    if manifest.get("sessionId") != session_id:
        raise BundleRejected("other-session")
    if len(manifest["files"]) > MAX_ENTRIES:
        raise BundleRejected("too-many-files")
    listed: dict[str, _Entry] = {}
    folded: set[str] = set()
    total = 0
    for entry in manifest["files"]:
        if not isinstance(entry, dict):
            raise BundleRejected("manifest-shape")
        path, digest, size = entry.get("path"), entry.get("sha256"), entry.get("bytes")
        if not isinstance(path, str) or not _PATH.fullmatch(path):
            raise BundleRejected("bad-path")
        wanted = _WANTED.fullmatch(path)
        if path.startswith(_FOLDERS) and not wanted:
            raise BundleRejected("bad-path")
        if path.lower() in folded:
            raise BundleRejected("duplicate-path")
        if not isinstance(digest, str) or not _DIGEST.fullmatch(digest):
            raise BundleRejected("manifest-shape")
        if type(size) is not int or size < 0:
            raise BundleRejected("manifest-shape")
        largest = MAX_BLOB if path.startswith("client/blobs/") else MAX_BUNDLE_FILE_BYTES
        if wanted and size > largest:
            raise BundleRejected("file-too-large")
        total += size
        if total > max_bytes:
            raise BundleRejected("too-large")
        folded.add(path.lower())
        listed[path] = _Entry(sha256=digest, size=size)
    try:
        root = manifest_root(manifest)
    except (ValueError, TypeError, OverflowError):
        raise BundleRejected("manifest-json") from None
    if manifest.get("merkleRoot") != root:
        raise BundleRejected("merkle-root")
    return listed


def _regular(member: tarfile.TarInfo) -> bool:
    """A plain file: no link, no device, no directory and no sparse file, whose size is not what
    the archive holds of it."""
    return member.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not member.issparse()


def _copy(source: IO[bytes], entry: _Entry, target: Path | None) -> None:
    digest = hashlib.sha256()
    left = entry.size
    out: BinaryIO | None = None
    if target is not None:
        target.parent.mkdir(parents=True, exist_ok=True)
        out = target.open("xb")
    try:
        while left:
            chunk = source.read(min(left, _CHUNK))
            if not chunk:
                raise BundleRejected("truncated")
            digest.update(chunk)
            left -= len(chunk)
            if out is not None:
                out.write(chunk)
    finally:
        if out is not None:
            out.close()
    if digest.hexdigest() != entry.sha256:
        raise BundleRejected("file-digest")


def has_payload(bundle: Path) -> bool:
    """Whether the bundle that was unpacked there holds a payload of the browser."""
    return bool(read_json((bundle / MANIFEST).read_bytes()).get("segments"))


def terms(bundle: Path) -> tuple[str | None, str | None]:
    """Until when the bundle that was unpacked there is kept, and its origin."""
    manifest = read_json((bundle / MANIFEST).read_bytes())
    return manifest.get("retainUntil"), manifest.get("origin")


def unpack(
    archive: Path, target: Path, *, session_id: str, manifest_digest: str, max_bytes: int
) -> None:
    """Unpacks what analysis reads of the bundle ``archive`` into the new directory ``target``.

    ``BundleRejected`` when it is not the bundle of ``session_id`` with the manifest
    ``manifest_digest``, or holds more than ``max_bytes``. ``target`` may hold files then.
    """
    target.mkdir()
    try:
        with archive.open("rb") as stream, tarfile.open(fileobj=stream, mode="r|") as tar:
            _unpack(tar, target, session_id, manifest_digest, max_bytes)
    except (tarfile.TarError, EOFError, RecursionError, OverflowError, ValueError, KeyError):
        # A RecursionError: tarfile follows a chain of extended headers by recursion.
        raise BundleRejected("bad-tar") from None


def _unpack(
    tar: tarfile.TarFile, target: Path, session_id: str, manifest_digest: str, max_bytes: int
) -> None:
    listed: dict[str, _Entry] | None = None
    entries = 0
    while (member := tar.next()) is not None:
        tar.members.clear()  # tarfile keeps every entry it read
        entries += 1
        if entries > MAX_ENTRIES + 1:
            raise BundleRejected("too-many-files")
        if not _regular(member):
            raise BundleRejected("not-a-file")
        source = tar.extractfile(member)
        if source is None:
            raise BundleRejected("not-a-file")
        if listed is None:
            if member.name != MANIFEST or not 0 <= member.size <= MAX_MANIFEST:
                raise BundleRejected("no-manifest")
            data = _read(source, member.size)
            if hashlib.sha256(data).hexdigest() != manifest_digest:
                raise BundleRejected("manifest-digest")
            listed = _listed(data, session_id, max_bytes)
            (target / MANIFEST).write_bytes(data)
            continue
        entry = listed.pop(member.name, None)
        if entry is None:
            raise BundleRejected("unlisted-file")
        if member.size != entry.size:
            raise BundleRejected("file-size")
        wanted = _WANTED.fullmatch(member.name)
        _copy(source, entry, target.joinpath(*member.name.split("/")) if wanted else None)
    if listed is None:
        raise BundleRejected("no-manifest")
    if listed:
        raise BundleRejected("missing-file")
