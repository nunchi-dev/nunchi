"""Parsers for the collect payload and the evidence-bundle manifest.

These dataclasses are convenience views used by the analysis pipeline. They check the fields the
pipeline relies on; full validation against the JSON Schemas happens at ingest.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from nunchi_analysis.contract.signals_gen import SIGNALS

__all__ = [
    "BundleManifest",
    "CollectPayload",
    "ContractError",
    "FileEntry",
    "SignalError",
    "SignalResult",
]


class ContractError(ValueError):
    """Raised when a document does not have the shape the contract requires."""


def _field(data: dict[str, Any], key: str, kind: type | tuple[type, ...]) -> Any:
    if key not in data:
        raise ContractError(f"missing required field {key!r}")
    value = data[key]
    # bool is a subclass of int; never accept it where a number is expected.
    if isinstance(value, bool) and bool not in (kind if isinstance(kind, tuple) else (kind,)):
        raise ContractError(f"field {key!r} must not be a boolean")
    if not isinstance(value, kind):
        raise ContractError(f"field {key!r} has unexpected type {type(value).__name__}")
    return value


@dataclass(frozen=True, slots=True)
class SignalError:
    name: str
    message: str


@dataclass(frozen=True, slots=True)
class SignalResult:
    """One collector's outcome. ``raw`` holds the values exactly as observed."""

    id: str
    v: int
    ctx: str
    ok: bool
    ms: float
    err: SignalError | None = None
    raw: Any = None
    raw_runs: tuple[Any, ...] = ()
    runs: int = 1
    stable_across_runs: bool | None = None
    timed_out: bool = False
    blob_refs: tuple[str, ...] = ()

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> SignalResult:
        signal_id = _field(data, "id", str)
        if signal_id not in SIGNALS:
            raise ContractError(f"unknown signal id {signal_id!r}")
        err = data.get("err")
        return cls(
            id=signal_id,
            v=_field(data, "v", int),
            ctx=_field(data, "ctx", str),
            ok=_field(data, "ok", bool),
            ms=float(_field(data, "ms", (int, float))),
            err=SignalError(name=str(err["name"]), message=str(err["message"])) if err else None,
            raw=data.get("raw"),
            raw_runs=tuple(data.get("rawRuns", ())),
            runs=int(data.get("runs", 1)),
            stable_across_runs=data.get("stableAcrossRuns"),
            timed_out=bool(data.get("timedOut", False)),
            blob_refs=tuple(data.get("blobRefs", ())),
        )


@dataclass(frozen=True, slots=True)
class CollectPayload:
    payload_version: int
    sid: str
    nonce: str
    sdk_version: str
    sdk_build_hash: str
    registry_version: str
    started_at: str
    signals: tuple[SignalResult, ...]
    consent_level: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> CollectPayload:
        sdk = _field(data, "sdk", dict)
        return cls(
            payload_version=_field(data, "payloadVersion", int),
            sid=_field(data, "sid", str),
            nonce=_field(data, "nonce", str),
            sdk_version=_field(sdk, "version", str),
            sdk_build_hash=_field(sdk, "buildHash", str),
            registry_version=_field(data, "registryVersion", str),
            started_at=_field(data, "startedAt", str),
            signals=tuple(SignalResult.from_dict(s) for s in _field(data, "signals", list)),
            consent_level=data.get("consentLevel"),
        )


@dataclass(frozen=True, slots=True)
class FileEntry:
    path: str
    sha256: str
    media_type: str
    bytes: int
    role: str

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> FileEntry:
        return cls(
            path=_field(data, "path", str),
            sha256=_field(data, "sha256", str),
            media_type=_field(data, "mediaType", str),
            bytes=_field(data, "bytes", int),
            role=_field(data, "role", str),
        )


@dataclass(frozen=True, slots=True)
class BundleManifest:
    bundle_version: int
    session_id: str
    created_at: str
    consent_level: str
    registry_version: str
    collectors: tuple[tuple[str, int], ...]
    files: tuple[FileEntry, ...]
    merkle_root: str
    origin: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> BundleManifest:
        collectors = tuple(
            (_field(c, "id", str), _field(c, "version", int))
            for c in _field(data, "collectors", list)
        )
        return cls(
            bundle_version=_field(data, "bundleVersion", int),
            session_id=_field(data, "sessionId", str),
            created_at=_field(data, "createdAt", str),
            consent_level=_field(data, "consentLevel", str),
            registry_version=_field(data, "registryVersion", str),
            collectors=collectors,
            files=tuple(FileEntry.from_dict(f) for f in _field(data, "files", list)),
            merkle_root=_field(data, "merkleRoot", str),
            origin=data.get("origin"),
        )
