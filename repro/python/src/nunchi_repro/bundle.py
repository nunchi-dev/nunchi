"""Evidence bundles on disk: reading, integrity verification and deterministic writing.

Implements the layout, file list and Merkle root of ``docs/specs/evidence-bundle.md``. A bundle is
a directory or a ``.tar`` / ``.tar.zst`` archive of one (:mod:`nunchi_repro.archive`): an archive is
unpacked into a scratch directory that lives as long as the :class:`Bundle`.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import stat
import tempfile
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import cached_property
from pathlib import Path
from typing import Any, BinaryIO

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from nunchi_analysis.contract import SIGNAL_IDS, BundleManifest, ContractError

from nunchi_repro.archive import ArchiveError, archive_kind, extract, write_archive
from nunchi_repro.canonical import canonical_bytes

__all__ = [
    "MANIFEST",
    "Bundle",
    "BundleError",
    "BundleWriter",
    "NotRegularFileError",
    "OutOfMemoryError",
    "Problem",
    "UnreadableFileError",
    "VerifyReport",
    "check_json_size",
    "client_part",
    "decode_public_key",
    "file_digest",
    "is_payload_id",
    "json_depth_ok",
    "key_id",
    "manifest_root",
    "merkle_root",
    "metadata_digest",
    "open_regular",
    "parse_json",
]

MANIFEST = "manifest.json"
# The bundle's own JSON and JSON Lines files (the manifest, the client and network records and
# everything under derived/) nest arrays and objects at most 64 levels deep and hold at most
# 64 MiB each; a file past either limit is malformed (docs/specs/evidence-bundle.md, "Limits on
# bundle files", PR #49). Depth is checked before parsing, so a hostile file cannot exhaust the
# stack. Client blobs are opaque bytes whatever their media type: only digest and size count.
MAX_JSON_DEPTH = 64
MAX_JSON_FILE_BYTES = 64 * 1024 * 1024
# A client blob holds at most 16 MiB, the most an uploaded blob may hold (an inline one holds at
# most 4 MiB decoded); docs/specs/collect-payload.md, "Limits".
MAX_BLOB_BYTES = 16 * 1024 * 1024
_JSON_SPECIAL = re.compile(r'["\\\[\]{}]')
PATH_PATTERN = re.compile(r"^(client|network|derived)/[A-Za-z0-9._/-]+$")
ROLES = frozenset({"client-raw", "client-blob", "network-raw", "derived-cache"})
SIGNALS_PATH = "client/signals.jsonl"
SERVER_SIGNALS_PATH = "network/signals.jsonl"
CLIENT_DIR = "client/"
BLOBS_DIR = "client/blobs/"
PAYLOADS_DIR = "client/payloads/"
# A payloadId is a UUID in its canonical form, lowercase: it names the envelope file, and no two
# paths of a bundle may differ only in letter case (docs/specs/evidence-bundle.md).
PAYLOAD_ID_PATTERN = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

_MANIFEST_ORDER = (
    "bundleVersion",
    "sessionId",
    "createdAt",
    "consentLevel",
    "origin",
    "sdk",
    "server",
    "registryVersion",
    "algorithms",
    "collectors",
    "env",
    "segments",
    "retainUntil",
    "grantedPermissions",
    "files",
    "missingBlobs",
    "merkleRoot",
    "signature",
)
_REGISTRY_ORDER = {signal_id: index for index, signal_id in enumerate(SIGNAL_IDS)}


class BundleError(ValueError):
    """Raised when a bundle cannot be read or written."""


def file_digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def merkle_root(entries: Iterable[tuple[str, str]]) -> str:
    """Merkle tree root over ``(path, sha256 hex)`` leaves (docs/specs/evidence-bundle.md).

    Leaves are ``SHA-256(0x00 || path || 0x00 || digest)`` in byte-wise path order; parents are
    ``SHA-256(0x01 || left || right)``; an odd node is promoted unchanged to the next level. A
    bundle's root also has the metadata leaf: see :func:`manifest_root`.
    """
    ordered = sorted(entries, key=lambda entry: entry[0].encode("utf-8"))
    paths = [path for path, _ in ordered]
    if len(set(paths)) != len(paths):
        raise BundleError("duplicate paths in the file list")
    if not ordered:
        raise BundleError("a bundle lists at least one file")
    level = [
        hashlib.sha256(b"\x00" + path.encode("utf-8") + b"\x00" + bytes.fromhex(digest)).digest()
        for path, digest in ordered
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


def metadata_digest(manifest: Mapping[str, Any]) -> str:
    """SHA-256 of the canonical JSON of the manifest without ``merkleRoot`` and ``signature``:
    the digest of the Merkle tree's metadata leaf, so the root binds every manifest field."""
    fields = {
        key: value for key, value in manifest.items() if key not in {"merkleRoot", "signature"}
    }
    return file_digest(canonical_bytes(fields))


def manifest_root(manifest: Mapping[str, Any]) -> str:
    """A bundle's Merkle root: one leaf per file plus the metadata leaf at ``manifest.json``."""
    leaves = [(entry["path"], entry["sha256"]) for entry in manifest["files"]]
    return merkle_root([*leaves, (MANIFEST, metadata_digest(manifest))])


def json_depth_ok(text: str, limit: int = MAX_JSON_DEPTH) -> bool:
    """Whether JSON text nests arrays and objects at most ``limit`` deep (strings skipped)."""
    depth = 0
    in_string = False
    skip = -1
    for match in _JSON_SPECIAL.finditer(text):
        position, char = match.start(), match.group()
        if position == skip:
            continue
        if in_string:
            if char == "\\":
                skip = position + 1  # the escaped character
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in "[{":
            depth += 1
            if depth > limit:
                return False
        elif char in "]}":
            depth -= 1
    return True


def check_json_size(size: int, source: str) -> None:
    """Refuses a bundle JSON or JSON Lines file of more than 64 MiB as malformed."""
    if size > MAX_JSON_FILE_BYTES:
        raise BundleError(
            f"{source}: {size} bytes, more than the {MAX_JSON_FILE_BYTES} bytes a bundle JSON "
            "file may hold"
        )


def _size_limit(path: str, role: str) -> int:
    """The most bytes a listed file may hold to be read: what a client blob may hold, whether the
    path or the role says it is one (a manifest can pair them freely), and for any other file
    what the largest of them, a JSON file, may hold."""
    blob = role == "client-blob" or path.startswith(BLOBS_DIR)
    return MAX_BLOB_BYTES if blob else MAX_JSON_FILE_BYTES


class NotRegularFileError(BundleError):
    """A bundle path that is a directory, a FIFO, a device or a socket. Only a regular file's size
    says how much reading it returns, so nothing else is read: a FIFO would wait for a writer and
    a device such as /dev/zero would never end."""


class UnreadableFileError(BundleError):
    """A bundle path that cannot be opened or read for another reason: a symbolic-link loop, a
    socket, a name the file system refuses or no permission. verify reports it as
    unreadable-file, as nunchi-replay does."""


class OutOfMemoryError(BundleError):
    """A bundle file that there is not enough memory to read. That says something about the
    machine and nothing about the bundle, so verify reports no problem for it and raises."""


# A FIFO is opened without blocking, so that it is refused at once instead of waiting for a writer;
# O_NONBLOCK does not change how a regular file reads.
_OPEN_FLAGS = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)


@contextmanager
def open_regular(path: Path, source: str) -> Iterator[tuple[BinaryIO, int]]:
    """Opens ``path`` when it is a regular file and yields it with the size of the open file.
    Symbolic links are followed, as both verifiers follow them. FileNotFoundError and
    NotADirectoryError pass through for a path that does not exist; any other failure to open
    it is an UnreadableFileError."""
    try:
        descriptor = os.open(path, _OPEN_FLAGS)
    except (FileNotFoundError, NotADirectoryError):
        raise
    except OSError as error:
        if path.is_dir():  # Windows does not open a directory at all
            raise NotRegularFileError(f"{source}: not a regular file") from None
        raise UnreadableFileError(f"{source}: {error.strerror or error}") from error
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise NotRegularFileError(f"{source}: not a regular file")
        file = os.fdopen(descriptor, "rb")
    except BaseException:
        os.close(descriptor)
        raise
    with file:
        yield file, info.st_size


@contextmanager
def _within_memory(source: str) -> Iterator[None]:
    """Reports that ``source`` cannot be read when there is not enough memory for it. The limits
    bound a file, but not what the machine has left, and JSON takes many times its size."""
    try:
        yield
    except MemoryError as error:
        raise OutOfMemoryError(f"{source}: not enough memory to read it") from error


def _read_document(path: Path, source: str) -> bytes:
    """A bundle JSON or JSON Lines file: a regular file of at most 64 MiB. It is measured before
    it is read, and no more than one byte past the limit is read even if it grows meanwhile."""
    try:
        with _within_memory(source), open_regular(path, source) as (file, size):
            check_json_size(size, source)
            data = file.read(MAX_JSON_FILE_BYTES + 1)
    except (FileNotFoundError, NotADirectoryError):
        raise
    except OSError as error:  # failing while it is read
        raise UnreadableFileError(f"{source}: {error.strerror or error}") from error
    check_json_size(len(data), source)
    return data


def _digest_of(file: BinaryIO, limit: int) -> tuple[int, str]:
    """The size and SHA-256 of what is left in ``file``, read 1 MiB at a time and never more than
    ``limit`` bytes: a procfs file reports size 0 and still returns data."""
    digest, size = hashlib.sha256(), 0
    while size < limit and (chunk := file.read(min(1 << 20, limit - size))):
        digest.update(chunk)
        size += len(chunk)
    return size, digest.hexdigest()


def _unique_members(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """A JSON object from its members, refusing a name that appears twice. Bundle JSON is I-JSON
    (docs/specs/evidence-bundle.md, "Canonical JSON"), which forbids repeats: json.loads would
    keep the last copy without a word, where Go's encoding/json merges the copies into a struct,
    so the two verifiers would read different manifests from one text."""
    members: dict[str, Any] = {}
    for name, value in pairs:
        if name in members:
            raise ValueError(f"member {name!r} appears more than once in an object")
        members[name] = value
    return members


def parse_json(data: bytes | str, source: str) -> Any:
    """Parses one JSON text of a bundle file: UTF-8, at most 64 MiB, nested at most 64 levels,
    and no object that names a member twice."""
    if isinstance(data, bytes):
        check_json_size(len(data), source)
    else:
        check_json_size(len(data.encode("utf-8", "surrogatepass")), source)
    with _within_memory(source):
        try:
            text = data.decode("utf-8") if isinstance(data, bytes) else data
        except UnicodeDecodeError as error:
            raise BundleError(f"{source}: {error}") from error
        if not json_depth_ok(text):
            raise BundleError(f"{source}: JSON nested deeper than {MAX_JSON_DEPTH} levels")
        try:
            return json.loads(text, object_pairs_hook=_unique_members)
        except ValueError as error:  # a JSONDecodeError, or a repeated member name
            raise BundleError(f"{source}: {error}") from error


def is_payload_id(value: object) -> bool:
    """True for a UUID in canonical form: 36 characters, lowercase hexadecimal digits."""
    return isinstance(value, str) and PAYLOAD_ID_PATTERN.fullmatch(value) is not None


def _check_path(path: str) -> None:
    if not PATH_PATTERN.fullmatch(path):
        raise BundleError(f"invalid bundle path {path!r}")
    if any(part in {"", ".", ".."} for part in path.split("/")):
        raise BundleError(f"invalid bundle path {path!r}")


def _envelope_problem(path: str) -> str | None:
    """Why ``path`` is not a valid envelope path, for paths under ``client/payloads/``."""
    if not path.startswith(PAYLOADS_DIR):
        return None
    name = path[len(PAYLOADS_DIR) :]
    if name.endswith(".json") and is_payload_id(name[: -len(".json")]):
        return None
    return "an envelope is named <payloadId>.json, the payloadId being a lowercase UUID"


def _blob_digest(path: str) -> str | None:
    """The SHA-256 that a path under ``client/blobs/`` is named after, None for another path."""
    if not path.startswith(BLOBS_DIR):
        return None
    return path.removeprefix(BLOBS_DIR).partition(".")[0]


def _declared_blobs(envelope: bytes, path: str) -> list[str]:
    """The SHA-256 of every blob that the payload envelope of ``path`` declares, each once. An
    envelope that is not the payload it is named after, or that has no canonical form (an
    unpaired surrogate), is a ValueError."""
    payload = parse_json(envelope, path)
    with _within_memory(path):
        canonical_bytes(payload)
    blobs = payload.get("blobs", []) if isinstance(payload, dict) else None
    if not isinstance(blobs, list):
        raise BundleError(f"{path}: not a payload envelope")
    payload_id = payload.get("payloadId")
    if path != f"{PAYLOADS_DIR}{payload_id}.json":
        raise BundleError(f"{path}: the envelope holds payloadId {payload_id!r}")
    digests = [blob.get("sha256") if isinstance(blob, dict) else None for blob in blobs]
    if not all(isinstance(digest, str) for digest in digests):
        raise BundleError(f"{path}: declares a blob without a sha256")
    return list(dict.fromkeys(digests))


def client_part(manifest: Mapping[str, Any]) -> dict[str, Any]:
    """The part of a bundle that replaying its payload envelopes through ingest rebuilds.

    These are the ``files`` entries under ``client/`` (path, digest, size and media type), the
    ``segments`` and ``missingBlobs``, the declared uploads the bundle lacks (docs/specs/
    evidence-bundle.md, "Ingest replay mode"; nunchi-dev/nunchi#46). Everything else is outside
    this comparison. The network files record the original connections; the other half of a
    replay feeds them back through the capture parsers, and the ``storage.session-correlation``
    record it rebuilds also needs the payload nonces of these envelopes. Derived files are rebuilt
    by recompute, and ``createdAt`` may precede the first payload.
    """
    files = {
        entry["path"]: {
            "sha256": entry["sha256"],
            "bytes": entry["bytes"],
            "mediaType": entry["mediaType"],
        }
        for entry in manifest["files"]
        if entry["path"].startswith(CLIENT_DIR)
    }
    return {
        "files": files,
        "segments": [dict(s) for s in manifest.get("segments", ())],
        "missingBlobs": [dict(m) for m in manifest.get("missingBlobs", ())],
    }


@dataclass(frozen=True, slots=True)
class Problem:
    kind: str
    path: str
    detail: str

    def __str__(self) -> str:
        return f"{self.kind}: {self.path}: {self.detail}"


@dataclass(frozen=True, slots=True)
class VerifyReport:
    problems: tuple[Problem, ...]
    merkle_root: str | None
    files: int
    # As nunchi-replay verify reports it: absent (no signature, no key), missing (a key was given
    # but the manifest is unsigned), valid, invalid, unknown-key (signed by a key other than the
    # one given) or unchecked (signed, but no key was given).
    signature: str = "absent"
    # The id of the key the signature names, if the manifest is signed.
    key_id: str | None = None

    @property
    def ok(self) -> bool:
        return not self.problems


_HEX = re.compile(r"(?:[0-9a-fA-F]{2})*")
_SIGNATURE_MEMBERS = ("alg", "keyId", "value")
# The manifest as nunchi-replay decodes it (server/internal/contract.BundleManifest, from
# schemas/evidence-bundle.schema.json), so that both verifiers judge one text alike. An object
# names its members by exact spelling, with their JSON types, and the ones it requires. A member
# that is not listed or is spelled in another letter case, a null, a value of another type, an
# integer written with a fraction or an exponent, past 64 bits or below 0 (each is a version, a
# count or a size), and a required member left out are refused, as encoding/json and
# nunchi-replay's checks refuse them. env is the environment spec, which neither verifier reads
# member by member.
_STRING, _ANY = "a string", "any value"
_INTEGER = "an integer of at most 64 bits that is not negative"


@dataclass(frozen=True)
class _Object:
    members: Mapping[str, Any]
    required: frozenset[str] = frozenset()


@dataclass(frozen=True)
class _Array:
    item: Any


@dataclass(frozen=True)
class _Map:
    value: Any


def _object(members: Mapping[str, Any], *required: str) -> _Object:
    return _Object(members, frozenset(required))


_BUILD = _object({"buildHash": _STRING, "version": _STRING}, "buildHash", "version")
_MANIFEST = _object(
    {
        "algorithms": _Map(_STRING),
        "bundleVersion": _INTEGER,
        "collectors": _Array(_object({"id": _STRING, "version": _INTEGER}, "id", "version")),
        "consentLevel": _STRING,
        "createdAt": _STRING,
        "env": _ANY,
        "files": _Array(
            _object(
                {
                    "bytes": _INTEGER,
                    "mediaType": _STRING,
                    "occurrences": _INTEGER,
                    "path": _STRING,
                    "role": _STRING,
                    "sha256": _STRING,
                },
                "path",
                "sha256",
                "mediaType",
                "bytes",
                "role",
            )
        ),
        "grantedPermissions": _Array(_STRING),
        "merkleRoot": _STRING,
        "missingBlobs": _Array(
            _object(
                {"bytes": _INTEGER, "mediaType": _STRING, "reason": _STRING, "sha256": _STRING},
                "sha256",
                "bytes",
                "mediaType",
                "reason",
            )
        ),
        "origin": _STRING,
        "registryVersion": _STRING,
        "retainUntil": _STRING,
        "sdk": _BUILD,
        "segments": _Array(
            _object(
                {
                    "attempt": _INTEGER,
                    "mode": _STRING,
                    "payloadId": _STRING,
                    "planId": _STRING,
                    "receivedAt": _STRING,
                },
                "payloadId",
                "mode",
                "receivedAt",
            )
        ),
        "server": _BUILD,
        "sessionId": _STRING,
        "signature": _object(
            {"alg": _STRING, "keyId": _STRING, "value": _STRING}, *_SIGNATURE_MEMBERS
        ),
    },
    "bundleVersion",
    "sessionId",
    "createdAt",
    "consentLevel",
    "sdk",
    "server",
    "registryVersion",
    "collectors",
    "files",
    "merkleRoot",
)
# missingBlobs[].reason: the upload never arrived, or the server refused it.
MISSING_REASONS = ("not-received", "rejected")


def _check_shape(value: Any, shape: Any, where: str) -> None:
    if value is None:
        raise BundleError(f"{where} is null")
    if shape is _ANY:
        return
    if shape is _STRING:
        if not isinstance(value, str):
            raise BundleError(f"{where} must be {_STRING}")
    elif shape is _INTEGER:
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value < 2**63:
            raise BundleError(f"{where} must be {_INTEGER}")
    elif isinstance(shape, _Array):
        if not isinstance(value, list):
            raise BundleError(f"{where} must be an array")
        for index, item in enumerate(value):
            _check_shape(item, shape.item, f"{where}[{index}]")
    elif isinstance(shape, _Map):
        if not isinstance(value, dict):
            raise BundleError(f"{where} must be an object")
        for name, item in value.items():
            _check_shape(item, shape.value, f"{where}.{name}")
    else:
        if not isinstance(value, dict):
            raise BundleError(f"{where} must be an object")
        for name, item in value.items():
            if name not in shape.members:
                raise BundleError(f"{where} has an unknown member {name!r}")
            _check_shape(item, shape.members[name], f"{where}.{name}")
        for name in sorted(shape.required - value.keys()):
            raise BundleError(f"{where} lacks the member {name!r}")


def _check_manifest(manifest: Mapping[str, Any]) -> None:
    """Refuses a manifest that nunchi-replay refuses: its shape, then the values it checks."""
    _check_shape(manifest, _MANIFEST, "manifest")
    if manifest["bundleVersion"] != 1:
        raise BundleError(f"unsupported bundleVersion {manifest['bundleVersion']}")
    for index, missing in enumerate(manifest.get("missingBlobs", ())):
        if missing["reason"] not in MISSING_REASONS:
            raise BundleError(f"missingBlobs[{index}] has the unknown reason {missing['reason']!r}")


def key_id(public_key: bytes) -> str:
    """The id a signature gives its key (docs/specs/evidence-bundle.md, "Merkle root"): the first
    16 lowercase hex characters of the SHA-256 of the raw 32-byte Ed25519 public key, as the
    capture server's seal.go derives it."""
    if len(public_key) != 32:
        raise BundleError(f"an Ed25519 public key is 32 bytes, not {len(public_key)}")
    return hashlib.sha256(public_key).hexdigest()[:16]


def decode_public_key(text: str) -> bytes:
    """A raw Ed25519 public key written in hex or else base64, decoded as ``nunchi-replay verify
    -pubkey`` decodes it."""
    try:
        key = bytes.fromhex(text) if _HEX.fullmatch(text) else _base64(text)
    except ValueError:
        key = b""
    if len(key) != 32:
        raise BundleError("expected a 32-byte Ed25519 key in hex or base64")
    return key


def _base64(text: str) -> bytes:
    """Padded standard base64, decoded as Go's base64.StdEncoding decodes it: line breaks are
    skipped, and anything else outside the alphabet is refused."""
    return base64.b64decode(text.replace("\r", "").replace("\n", ""), validate=True)


def _signature(manifest: Mapping[str, Any]) -> dict[str, str] | None:
    """The manifest's signature with alg, keyId and value as strings ("" when left out), or None
    when it carries none. A signature that is not such an object is refused, as the capture
    server's decoder refuses it, rather than judged: it is not a signature at all."""
    signature = manifest.get("signature")
    if signature is None:
        return None
    if not isinstance(signature, dict):
        raise BundleError("the signature must be an object")
    for name in signature:
        if name not in _SIGNATURE_MEMBERS:
            raise BundleError(f"the signature has an unknown member {name!r}")
    members = {}
    for name in _SIGNATURE_MEMBERS:
        value = signature.get(name)
        if value is not None and not isinstance(value, str):
            raise BundleError(f"the signature's {name} must be a string")
        members[name] = value or ""
    return members


def _check_signature(
    signature: Mapping[str, str] | None,
    root: str,
    public_key: bytes | None,
    problems: list[Problem],
) -> str:
    """The signature's status in a VerifyReport, adding a problem when it fails."""
    if public_key is None:
        return "absent" if signature is None else "unchecked"
    own_id = key_id(public_key)  # refuses a key that is not 32 bytes, signed manifest or not
    if signature is None:
        detail = "a public key was given but the manifest carries no signature"
        problems.append(Problem("signature-missing", MANIFEST, detail))
        return "missing"
    if signature["keyId"] != own_id:
        detail = f"signed by key {signature['keyId']!r}, not by the given key {own_id}"
        problems.append(Problem("signature-unknown-key", MANIFEST, detail))
        return "unknown-key"
    if not _signature_matches(public_key, root, signature):
        detail = "Ed25519 signature does not match the Merkle root"
        problems.append(Problem("signature-invalid", MANIFEST, detail))
        return "invalid"
    return "valid"


def _signature_matches(public_key: bytes, root: str, signature: Mapping[str, str]) -> bool:
    """Whether ``signature`` is an Ed25519 signature by ``public_key`` over the bytes of the hex
    ``root``."""
    if signature["alg"] != "ed25519" or not _HEX.fullmatch(root):
        return False
    try:
        value = _base64(signature["value"])
        Ed25519PublicKey.from_public_bytes(public_key).verify(value, bytes.fromhex(root))
    except (ValueError, InvalidSignature):
        return False
    return True


@dataclass(frozen=True)
class Bundle:
    """A bundle directory. ``manifest`` is the parsed ``manifest.json`` as written.

    For a bundle opened from an archive, ``root`` is the scratch directory it was unpacked into
    and ``source`` the archive; the scratch directory is removed by :meth:`close` or when the
    bundle is garbage-collected.
    """

    root: Path
    manifest: dict[str, Any]
    source: Path | None = None
    _scratch: tempfile.TemporaryDirectory[str] | None = field(
        default=None, repr=False, compare=False
    )

    @classmethod
    def open(cls, path: str | Path, *, max_bytes: int | None = None) -> Bundle:
        """Opens a bundle directory, or a ``.tar`` / ``.tar.zst`` archive of one.

        ``max_bytes`` bounds what an archive may unpack to (default 4 GiB).
        """
        source = Path(path)
        if archive_kind(source) and not source.is_dir():
            scratch = tempfile.TemporaryDirectory(prefix="nunchi-bundle-")
            try:
                limits = {"max_bytes": max_bytes} if max_bytes else {}
                extract(source, scratch.name, **limits)
                opened = cls._open_dir(Path(scratch.name), shown=source)
            except (ArchiveError, BundleError, OSError) as error:
                scratch.cleanup()
                if isinstance(error, BundleError):
                    raise
                if isinstance(error, FileNotFoundError) and not source.exists():
                    raise BundleError(f"{source}: no such archive") from None
                raise BundleError(str(error)) from error
            return cls(opened.root, opened.manifest, source=source, _scratch=scratch)
        return cls._open_dir(source)

    def close(self) -> None:
        """Removes the scratch directory of an archive bundle; a no-op for directories."""
        if self._scratch is not None:
            self._scratch.cleanup()

    def __enter__(self) -> Bundle:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    @classmethod
    def _open_dir(cls, root: Path, *, shown: Path | None = None) -> Bundle:
        manifest_path = root / MANIFEST
        if shown is not None:
            label = f"{shown}:{MANIFEST}"
            if not manifest_path.is_file():
                raise BundleError(f"{shown} holds no {MANIFEST}: not a bundle archive")
        else:
            label = str(manifest_path)
        try:
            data = _read_document(manifest_path, label)
        except (FileNotFoundError, NotADirectoryError):
            raise BundleError(f"{root} is not a bundle directory (no {MANIFEST})") from None
        manifest = parse_json(data, label)
        if not isinstance(manifest, dict):
            raise BundleError(f"{label}: the manifest must be a JSON object")
        try:
            _check_manifest(manifest)
            BundleManifest.from_dict(manifest)
            if not manifest["files"]:
                # As the schema (files.minItems 1) and nunchi-replay refuse it.
                raise BundleError("the manifest lists no files")
            _signature(manifest)
        except (ContractError, BundleError) as error:
            raise BundleError(f"{label}: {error}") from error
        return cls(root=root, manifest=manifest)

    @property
    def session_id(self) -> str:
        return str(self.manifest["sessionId"])

    @cached_property
    def file_entries(self) -> dict[str, dict[str, Any]]:
        """The manifest's file entries by path, built once: a manifest can list half a million."""
        return {entry["path"]: entry for entry in self.manifest["files"]}

    def has(self, path: str) -> bool:
        return path in self.file_entries

    def _listed(self, path: str) -> Path:
        _check_path(path)
        if path not in self.file_entries:
            raise BundleError(f"{path} is not listed in the manifest")
        return self.root / path

    def read(self, path: str) -> bytes:
        """Reads a listed file whole, as :meth:`chunks` yields it."""
        with _within_memory(path):
            return b"".join(self.chunks(path))

    def chunks(self, path: str) -> Iterator[bytes]:
        """Yields a listed file in pieces of at most 1 MiB: a regular file of the size its manifest
        entry gives, which is at most 16 MiB for a client blob and 64 MiB for any other file. No
        more than that size and one byte is read, so a file that reports size 0 and keeps
        returning data (procfs), or a large sparse file, cannot exhaust memory. Unlisted paths
        are refused: the manifest is the bundle."""
        target = self._listed(path)
        entry = self.file_entries[path]
        expected = entry["bytes"]
        limit = _size_limit(path, entry["role"])
        if expected > limit:
            kind = "client blob" if limit == MAX_BLOB_BYTES else "file of a bundle"
            raise BundleError(f"{path}: {expected} bytes, more than the {limit} a {kind} may hold")
        left = expected + 1
        try:
            with open_regular(target, path) as (file, size):
                if size != expected:
                    raise BundleError(f"{path}: {size} bytes, manifest {expected}")
                while left and (chunk := file.read(min(1 << 20, left))):
                    left -= len(chunk)
                    yield chunk
        except (FileNotFoundError, NotADirectoryError) as error:
            raise BundleError(f"{path}: listed but not present") from error
        except OSError as error:
            raise UnreadableFileError(f"{path}: {error.strerror or error}") from error
        if left != 1:
            raise BundleError(f"{path}: {expected + 1 - left} bytes read, manifest {expected}")

    def read_document(self, path: str) -> bytes:
        """Reads a listed JSON or JSON Lines file of the bundle's writers (a record file or a
        derived file, never a client blob). One that is not a regular file, or holds more than
        64 MiB, is malformed and is refused before it is read."""
        try:
            return _read_document(self._listed(path), path)
        except (FileNotFoundError, NotADirectoryError) as error:
            raise BundleError(f"{path}: listed but not present") from error

    def _records(self, path: str) -> list[dict[str, Any]]:
        if not self.has(path):
            return []
        records = []
        # Records end at a line feed only: canonical JSON writes U+0085, U+2028 and U+2029 inside
        # strings literally, and str.splitlines() would cut a record at each of them.
        for number, line in enumerate(self.read_document(path).split(b"\n"), 1):
            if not line.strip():
                continue
            record = parse_json(line, f"{path}:{number}")
            if not isinstance(record, dict):
                raise BundleError(f"{path}:{number}: a signal result must be an object")
            records.append(record)
        return records

    def signal_records(self) -> list[dict[str, Any]]:
        """Every line of ``client/signals.jsonl``, in file order (segments are appended)."""
        return self._records(SIGNALS_PATH)

    def server_records(self) -> list[dict[str, Any]]:
        """Every line of ``network/signals.jsonl``: parsed server-side signals (ctx ``server``)."""
        return self._records(SERVER_SIGNALS_PATH)

    def payloads(self) -> list[dict[str, Any]]:
        """Stored payload envelopes (``client/payloads/<payloadId>.json``) in segment order.

        Bundles written before the envelopes were specified have none and return [].
        """
        stored = {}
        for path in self.file_entries:
            if not path.startswith(PAYLOADS_DIR):
                continue
            problem = _envelope_problem(path)
            if problem:
                raise BundleError(f"{path}: {problem}")
            payload = parse_json(self.read_document(path), path)
            payload_id = payload.get("payloadId") if isinstance(payload, dict) else None
            if path != f"{PAYLOADS_DIR}{payload_id}.json":
                raise BundleError(f"{path}: the envelope holds payloadId {payload_id!r}")
            stored[payload_id] = payload
        order = [segment["payloadId"] for segment in self.manifest.get("segments", ())]
        ordered = [stored.pop(payload_id) for payload_id in order if payload_id in stored]
        return ordered + [stored[key] for key in sorted(stored, key=str)]

    def iter_disk_files(self) -> Iterator[str]:
        for item in sorted(self.root.rglob("*")):
            if item.is_file():
                relative = item.relative_to(self.root).as_posix()
                if relative != MANIFEST:
                    yield relative

    def verify(self, public_key: bytes | None = None) -> VerifyReport:
        """Checks every listed file's size and SHA-256, unlisted files, the Merkle root and, given
        the raw 32-byte Ed25519 ``public_key``, the signature over the root, as ``nunchi-replay
        verify -pubkey`` does: with a key, an unsigned manifest fails (signature-missing), or
        stripping the signature from a tampered bundle would pass, and so does a signature whose
        keyId is not the key's id (signature-unknown-key): a key the verifier does not hold made
        it. Without a key the signature is optional, as the spec has it.

        Also checks what keeps a bundle storable as a directory on any file system: payload ids
        in their canonical lowercase form and no two paths that differ only in letter case. And
        every blob that a stored payload declares is a file or in ``missingBlobs``, the file being
        the content it is named after: ingest sees to that, so a bundle that does not account
        for one was altered or written wrongly (nunchi-dev/nunchi#46). A record's ``blobRef``
        that its payload does not declare is the client's own, and no problem of the bundle.
        """
        problems: list[Problem] = []
        entries = self.manifest["files"]
        seen: set[str] = set()
        folded: dict[str, str] = {}
        digests: list[tuple[str, str]] = []
        envelopes: list[str] = []  # those that are as they are listed
        for segment in self.manifest.get("segments", ()):
            if not is_payload_id(segment["payloadId"]):
                problems.append(
                    Problem(
                        "bad-payload-id",
                        MANIFEST,
                        f"segment payloadId {segment['payloadId']!r} is not a lowercase UUID",
                    )
                )
        for entry in entries:
            path = entry["path"]
            if path in seen:
                problems.append(Problem("duplicate-path", path, "listed more than once"))
                continue
            seen.add(path)
            other = folded.setdefault(path.lower(), path)
            if other != path:
                problems.append(
                    Problem("case-collision", path, f"differs from {other} only in letter case")
                )
            try:
                _check_path(path)
            except BundleError as error:
                problems.append(Problem("bad-path", path, str(error)))
                continue
            envelope_problem = _envelope_problem(path)
            if envelope_problem:
                problems.append(Problem("bad-payload-id", path, envelope_problem))
            if entry.get("role") not in ROLES:
                problems.append(Problem("bad-role", path, f"unknown role {entry.get('role')!r}"))
            if _blob_digest(path) not in (None, entry["sha256"]):
                detail = f"a blob is named after its sha256, {entry['sha256']}"
                problems.append(Problem("bad-blob-name", path, detail))
            digests.append((path, entry["sha256"]))
            try:
                with open_regular(self.root / path, path) as (file, size):
                    # Read no further than the open file's size: a size that differs from the
                    # entry's already tells, and a procfs file of size 0 never ends.
                    read, actual = (
                        _digest_of(file, size + 1) if size == entry["bytes"] else (size, "")
                    )
            except (FileNotFoundError, NotADirectoryError):
                problems.append(Problem("missing-file", path, "listed but not present"))
                continue
            except NotRegularFileError:
                problems.append(Problem("not-regular-file", path, "listed but not a regular file"))
                continue
            except (UnreadableFileError, OSError) as error:
                problems.append(Problem("unreadable-file", path, str(error)))
                continue
            if read != entry["bytes"]:
                problems.append(
                    Problem("size-mismatch", path, f"{read} bytes, manifest {entry['bytes']}")
                )
            elif actual != entry["sha256"]:
                problems.append(
                    Problem("digest-mismatch", path, f"sha256 {actual}, manifest {entry['sha256']}")
                )
            elif path.startswith(PAYLOADS_DIR) and not envelope_problem:
                envelopes.append(path)
        problems.extend(self._blob_problems(envelopes))
        for path in self.iter_disk_files():
            if path not in seen:
                problems.append(Problem("unlisted-file", path, "present but not in the manifest"))
        root = None
        if not any(p.kind == "duplicate-path" for p in problems):
            # With the metadata leaf even when no listed path is usable: the root the manifest
            # states, which its signature covers, must bind the metadata in every case.
            root = merkle_root([*digests, (MANIFEST, metadata_digest(self.manifest))])
            if root != self.manifest["merkleRoot"]:
                problems.append(
                    Problem(
                        "merkle-mismatch",
                        MANIFEST,
                        f"computed {root}, manifest {self.manifest['merkleRoot']}",
                    )
                )
        signature = _signature(self.manifest)
        status = _check_signature(signature, self.manifest["merkleRoot"], public_key, problems)
        return VerifyReport(
            problems=tuple(problems),
            merkle_root=root,
            files=len(entries),
            signature=status,
            key_id=(signature["keyId"] or None) if signature else None,
        )

    def _blob_problems(self, envelopes: Iterable[str]) -> Iterator[Problem]:
        """The blobs that the ``envelopes`` declare and the manifest does not account for."""
        accounted = {
            entry["sha256"]
            for path, entry in self.file_entries.items()
            if _blob_digest(path) == entry["sha256"]
        }
        accounted.update(blob["sha256"] for blob in self.manifest.get("missingBlobs", ()))
        for path in envelopes:
            try:
                declared = _declared_blobs(self.read_document(path), path)
            except OutOfMemoryError:
                raise
            except ValueError as error:
                yield Problem("bad-payload", path, str(error).removeprefix(f"{path}: "))
                continue
            for digest in declared:
                if digest not in accounted:
                    detail = f"declares blob {digest}, neither a file nor in missingBlobs"
                    yield Problem("missing-blob", path, detail)


@dataclass
class _PendingFile:
    data: bytes
    media_type: str
    role: str
    occurrences: int = 1


@dataclass
class BundleWriter:
    """Assembles a bundle and writes it deterministically (same inputs, same bytes)."""

    session_id: str
    created_at: str
    consent_level: str
    registry_version: str
    sdk: Mapping[str, str]
    server: Mapping[str, str]
    origin: str | None = None
    algorithms: Mapping[str, str] | None = None
    env: Mapping[str, Any] | None = None
    retain_until: str | None = None
    granted_permissions: tuple[str, ...] = ()
    collectors: dict[str, int] = field(default_factory=dict)
    segments: list[dict[str, Any]] = field(default_factory=list)
    missing_blobs: dict[str, dict[str, Any]] = field(default_factory=dict)
    _files: dict[str, _PendingFile] = field(default_factory=dict)
    _folded: dict[str, str] = field(default_factory=dict)

    def add_file(
        self, path: str, data: bytes, *, media_type: str, role: str, occurrences: int = 1
    ) -> None:
        """Adds a file; identical content at the same path counts more occurrences."""
        _check_path(path)
        if role not in ROLES:
            raise BundleError(f"unknown role {role!r}")
        if occurrences < 1:
            raise BundleError(f"{path}: occurrences must be at least 1")
        envelope_problem = _envelope_problem(path)
        if envelope_problem:
            raise BundleError(f"{path}: {envelope_problem}")
        other = self._folded.setdefault(path.lower(), path)
        if other != path:
            raise BundleError(f"{path} differs from {other} only in letter case")
        existing = self._files.get(path)
        if existing is not None:
            if existing.data != data:
                raise BundleError(f"{path} was already added with different content")
            existing.occurrences += occurrences
            return
        self._files[path] = _PendingFile(
            data=data, media_type=media_type, role=role, occurrences=occurrences
        )

    def add_json(self, path: str, value: Any, *, role: str) -> None:
        """Adds a JSON file in canonical form (docs/proposals/W6-contract.md, item 2)."""
        self.add_file(
            path, canonical_bytes(value) + b"\n", media_type="application/json", role=role
        )

    def add_missing_blob(self, sha256: str, size: int, media_type: str, reason: str) -> None:
        """Records a blob declared with encoding upload that the bundle does not hold
        (missingBlobs, nunchi-dev/nunchi#46). The first declaration of a blob describes it; one
        the bundle comes to hold is left out of the manifest."""
        if reason not in MISSING_REASONS:
            raise BundleError(f"unknown missingBlobs reason {reason!r}")
        self.missing_blobs.setdefault(
            sha256, {"sha256": sha256, "bytes": size, "mediaType": media_type, "reason": reason}
        )

    def add_collector(self, signal_id: str, version: int) -> None:
        previous = self.collectors.get(signal_id)
        if previous is not None and previous != version:
            raise BundleError(f"{signal_id} recorded with versions {previous} and {version}")
        self.collectors[signal_id] = version

    def add_segment(
        self,
        payload_id: str,
        mode: str,
        received_at: str,
        *,
        plan_id: str | None = None,
        attempt: int | None = None,
    ) -> bool:
        """Records an ingested payload. A repeated payloadId is a duplicate and returns False.

        A payloadId in any other spelling than the canonical lowercase UUID is refused, as ingest
        does (docs/specs/dedup.md): ids that are equal as UUIDs must be equal as strings.
        """
        if not is_payload_id(payload_id):
            raise BundleError(f"payloadId {payload_id!r} is not a UUID in lowercase canonical form")
        if any(segment["payloadId"] == payload_id for segment in self.segments):
            return False
        segment: dict[str, Any] = {"payloadId": payload_id, "mode": mode}
        if plan_id is not None:
            segment["planId"] = plan_id
        segment["receivedAt"] = received_at
        if attempt is not None:
            segment["attempt"] = attempt
        self.segments.append(segment)
        return True

    def file_list(self) -> list[dict[str, Any]]:
        entries = []
        for path in sorted(self._files, key=lambda p: p.encode("utf-8")):
            pending = self._files[path]
            entry: dict[str, Any] = {
                "path": path,
                "sha256": file_digest(pending.data),
                "mediaType": pending.media_type,
                "bytes": len(pending.data),
                "role": pending.role,
            }
            if pending.occurrences > 1:
                entry["occurrences"] = pending.occurrences
            entries.append(entry)
        return entries

    def manifest(self) -> dict[str, Any]:
        files = self.file_list()
        held = {_blob_digest(path) for path in self._files}
        if not files:
            raise BundleError("a bundle needs at least one file")
        if self.origin == "visitor" and self.retain_until is None:
            raise BundleError("visitor bundles must declare retainUntil")
        collectors = [
            {"id": signal_id, "version": version}
            for signal_id, version in sorted(
                self.collectors.items(),
                key=lambda item: (_REGISTRY_ORDER.get(item[0], len(_REGISTRY_ORDER)), item[0]),
            )
        ]
        values: dict[str, Any] = {
            "bundleVersion": 1,
            "sessionId": self.session_id,
            "createdAt": self.created_at,
            "consentLevel": self.consent_level,
            "origin": self.origin,
            # Fixed member order, so that manifests are byte-stable however builds were read.
            "sdk": {"version": self.sdk["version"], "buildHash": self.sdk["buildHash"]},
            "server": {"version": self.server["version"], "buildHash": self.server["buildHash"]},
            "registryVersion": self.registry_version,
            "algorithms": dict(sorted(self.algorithms.items())) if self.algorithms else None,
            "collectors": collectors,
            "env": dict(self.env) if self.env is not None else None,
            "segments": list(self.segments) or None,
            "retainUntil": self.retain_until,
            "grantedPermissions": list(self.granted_permissions) or None,
            "files": files,
            "missingBlobs": [
                self.missing_blobs[digest] for digest in sorted(self.missing_blobs.keys() - held)
            ]
            or None,
        }
        manifest = {key: values[key] for key in _MANIFEST_ORDER if values.get(key) is not None}
        manifest["merkleRoot"] = manifest_root(manifest)
        BundleManifest.from_dict(manifest)
        return manifest

    def write(self, destination: str | Path) -> Bundle:
        """Writes the bundle into ``destination``: a directory, which must not exist or be empty,
        or, for a name ending in ``.tar`` or ``.tar.zst``, a deterministic archive as the capture
        server exports it (manifest first, then the files in path order, mtime 0, uid and gid 0,
        mode 0644), which must not exist."""
        root = Path(destination)
        if archive_kind(root):
            manifest = self.manifest()
            entries = [(MANIFEST, canonical_bytes(manifest) + b"\n")]
            entries += [(path, self._files[path].data) for path in sorted(self._files)]
            try:
                write_archive(entries, root)
            except ArchiveError as error:
                raise BundleError(str(error)) from error
            return Bundle.open(root)
        if root.exists() and any(root.iterdir()):
            raise BundleError(f"{root} is not empty")
        manifest = self.manifest()
        for path, pending in self._files.items():
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(pending.data)
        # Every JSON document of a bundle is canonical JSON plus a line feed, the manifest too.
        (root / MANIFEST).write_bytes(canonical_bytes(manifest) + b"\n")
        return Bundle(root=root, manifest=manifest)
