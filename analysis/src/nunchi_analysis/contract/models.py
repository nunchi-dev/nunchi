"""Parsers for the collect payload, the evidence-bundle manifest and the collection plan.

These dataclasses are convenience views used by the analysis pipeline. They check the fields the
pipeline relies on; full validation against the JSON Schemas happens at ingest.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from nunchi_analysis.contract.signals_gen import SIGNALS

__all__ = [
    "EXEC_CONTEXTS",
    "PAYLOAD_MODES",
    "PLAN_MODES",
    "PROBE_PATH_PATTERN",
    "SKIP_REASONS",
    "BundleManifest",
    "CollectPayload",
    "CollectionPlan",
    "ContractError",
    "EnvSummary",
    "FileEntry",
    "IceServer",
    "PlanRequest",
    "ProbeParameters",
    "Segment",
    "SignalError",
    "SignalResult",
    "Skipped",
]

PAYLOAD_MODES = frozenset({"full", "delta", "heartbeat"})
PLAN_MODES = frozenset({"full", "delta", "heartbeat", "none"})
EXEC_CONTEXTS = frozenset({"window", "worker", "sharedworker", "serviceworker", "iframe"})
SKIP_REASONS = frozenset(
    {
        "consent",
        "context",
        "secure-context",
        "cross-origin-isolation",
        "user-activation",
        "permission",
        "unsupported",
        "plan",
    }
)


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


def _choice(data: dict[str, Any], key: str, allowed: frozenset[str]) -> str:
    value = _field(data, key, str)
    if value not in allowed:
        raise ContractError(f"field {key!r} must be one of {sorted(allowed)}, got {value!r}")
    return value


def _digest(data: dict[str, Any], key: str) -> str:
    value = _field(data, key, str)
    if len(value) != 64 or any(c not in "0123456789abcdef" for c in value):
        raise ContractError(f"field {key!r} must be a lowercase hex SHA-256")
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
class Skipped:
    """A collector the SDK did not run; ``ctx`` is the execution context that skipped it.

    ``reason`` and ``ctx`` may lie outside ``SKIP_REASONS`` and ``EXEC_CONTEXTS``: a newer SDK may
    know more of them.
    """

    id: str
    reason: str
    ctx: str = "window"

    @classmethod
    def list_from(cls, entries: Any) -> tuple[Skipped, ...]:
        """The well-formed entries of a payload's ``skipped`` member, in their order.

        A skip only explains why a signal is absent, so it never makes a payload unreadable:
        entries that are not objects, or lack a string id, a non-empty string reason or (when
        given) a string ctx, are ignored, as is a member that is not an array. The same rule as
        ``evidence.skips_from_envelope``.
        """
        if not isinstance(entries, list):
            return ()
        out: list[Skipped] = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            skip = cls(
                id=entry.get("id"), reason=entry.get("reason"), ctx=entry.get("ctx", "window")
            )
            if all(isinstance(v, str) for v in (skip.id, skip.reason, skip.ctx)) and skip.reason:
                out.append(skip)
        return tuple(out)


@dataclass(frozen=True, slots=True)
class CollectPayload:
    """What the SDK posts to ingest. ``payload_id`` is the idempotency key (docs/specs/dedup.md)."""

    payload_version: int
    sid: str
    nonce: str
    payload_id: str
    mode: str
    env_digest: str
    sdk_version: str
    sdk_build_hash: str
    registry_version: str
    started_at: str
    signals: tuple[SignalResult, ...]
    skipped: tuple[Skipped, ...] = ()
    attempt: int = 1
    plan_id: str | None = None
    consent_level: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> CollectPayload:
        sdk = _field(data, "sdk", dict)
        mode = _choice(data, "mode", PAYLOAD_MODES)
        signals = tuple(SignalResult.from_dict(s) for s in _field(data, "signals", list))
        if mode == "heartbeat" and signals:
            raise ContractError("heartbeat payloads carry no signals")
        return cls(
            payload_version=_field(data, "payloadVersion", int),
            sid=_field(data, "sid", str),
            nonce=_field(data, "nonce", str),
            payload_id=_field(data, "payloadId", str),
            mode=mode,
            env_digest=_digest(data, "envDigest"),
            sdk_version=_field(sdk, "version", str),
            sdk_build_hash=_field(sdk, "buildHash", str),
            registry_version=_field(data, "registryVersion", str),
            started_at=_field(data, "startedAt", str),
            signals=signals,
            skipped=Skipped.list_from(data.get("skipped")),
            attempt=int(data.get("attempt", 1)),
            plan_id=data.get("planId"),
            consent_level=data.get("consentLevel"),
        )

    @property
    def dedup_key(self) -> tuple[str, str]:
        """Ingest stores each (sid, payloadId) pair once; retries and duplicate sends collapse."""
        return (self.sid, self.payload_id)


@dataclass(frozen=True, slots=True)
class FileEntry:
    path: str
    sha256: str
    media_type: str
    bytes: int
    role: str
    occurrences: int = 1

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> FileEntry:
        return cls(
            path=_field(data, "path", str),
            sha256=_field(data, "sha256", str),
            media_type=_field(data, "mediaType", str),
            bytes=_field(data, "bytes", int),
            role=_field(data, "role", str),
            occurrences=int(data.get("occurrences", 1)),
        )


@dataclass(frozen=True, slots=True)
class Segment:
    """One ingested payload that contributed to a bundle."""

    payload_id: str
    mode: str
    received_at: str
    plan_id: str | None = None
    attempt: int = 1

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Segment:
        return cls(
            payload_id=_field(data, "payloadId", str),
            mode=_choice(data, "mode", PAYLOAD_MODES),
            received_at=_field(data, "receivedAt", str),
            plan_id=data.get("planId"),
            attempt=int(data.get("attempt", 1)),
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
    segments: tuple[Segment, ...] = ()
    retain_until: str | None = None
    granted_permissions: tuple[str, ...] = ()

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> BundleManifest:
        collectors = tuple(
            (_field(c, "id", str), _field(c, "version", int))
            for c in _field(data, "collectors", list)
        )
        segments = tuple(Segment.from_dict(s) for s in data.get("segments", ()))
        payload_ids = [s.payload_id for s in segments]
        if len(set(payload_ids)) != len(payload_ids):
            raise ContractError("a payloadId appears in more than one segment")
        origin = data.get("origin")
        retain_until = data.get("retainUntil")
        if origin == "visitor" and retain_until is None:
            raise ContractError("visitor bundles must declare retainUntil")
        return cls(
            bundle_version=_field(data, "bundleVersion", int),
            session_id=_field(data, "sessionId", str),
            created_at=_field(data, "createdAt", str),
            consent_level=_field(data, "consentLevel", str),
            registry_version=_field(data, "registryVersion", str),
            collectors=collectors,
            files=tuple(FileEntry.from_dict(f) for f in _field(data, "files", list)),
            merkle_root=_field(data, "merkleRoot", str),
            origin=origin,
            segments=segments,
            retain_until=retain_until,
            granted_permissions=tuple(data.get("grantedPermissions", ())),
        )


@dataclass(frozen=True, slots=True)
class EnvSummary:
    """Canonical low-cost environment summary hashed into ``envDigest``."""

    user_agent: str
    platform: str
    languages: tuple[str, ...]
    time_zone: str
    screen: tuple[int, int, int]
    device_pixel_ratio: float
    hardware_concurrency: int
    ua_brands: tuple[str, ...] = ()

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> EnvSummary:
        screen = _field(data, "screen", list)
        if len(screen) != 3:
            raise ContractError("field 'screen' must be [width, height, colorDepth]")
        return cls(
            user_agent=_field(data, "userAgent", str),
            platform=_field(data, "platform", str),
            languages=tuple(_field(data, "languages", list)),
            time_zone=_field(data, "timeZone", str),
            screen=(int(screen[0]), int(screen[1]), int(screen[2])),
            device_pixel_ratio=float(_field(data, "devicePixelRatio", (int, float))),
            hardware_concurrency=_field(data, "hardwareConcurrency", int),
            ua_brands=tuple(data.get("uaBrands", ())),
        )


@dataclass(frozen=True, slots=True)
class PlanRequest:
    sid: str
    nonce: str
    registry_version: str
    env_digest: str
    env: EnvSummary
    last_plan_id: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> PlanRequest:
        return cls(
            sid=_field(data, "sid", str),
            nonce=_field(data, "nonce", str),
            registry_version=_field(data, "registryVersion", str),
            env_digest=_digest(data, "envDigest"),
            env=EnvSummary.from_dict(_field(data, "env", dict)),
            last_plan_id=data.get("lastPlanId"),
        )


@dataclass(frozen=True, slots=True)
class IceServer:
    """Passed unchanged to RTCPeerConnection. A TURN server carries TURN REST API credentials:
    ``username`` is ``<expiry in Unix seconds>:<nonce>``, ``credential`` is
    ``base64(HMAC-SHA1(secret, username))``."""

    urls: tuple[str, ...]
    username: str | None = None
    credential: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> IceServer:
        urls = tuple(_field(data, "urls", list))
        schemes = ("stun:", "turn:", "turns:")
        if not urls or not all(isinstance(url, str) and url.startswith(schemes) for url in urls):
            raise ContractError("ICE server urls must be stun:, turn: or turns: URLs")
        return cls(urls=urls, username=data.get("username"), credential=data.get("credential"))


# The pattern of ``cssProbeStylesheetUrl`` in schemas/collection-plan.schema.json: a plain relative
# path without scheme, leading slash, dot segments, query or fragment.
PROBE_PATH_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_.~-]*(/[A-Za-z0-9][A-Za-z0-9_.~-]*)*$"
_PROBE_PATH = re.compile(PROBE_PATH_PATTERN)


@dataclass(frozen=True, slots=True)
class ProbeParameters:
    """Probe values the server derives from the plan request's page nonce (docs/specs/dedup.md).

    ``css_probe_stylesheet_url`` is a path relative to the URL of the plan request; the SDK
    resolves it against that URL, so the stylesheet stays under the collection API's base.
    """

    ice_servers: tuple[IceServer, ...] = ()
    resolver_probe_url: str | None = None
    css_probe_stylesheet_url: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ProbeParameters:
        stylesheet = data.get("cssProbeStylesheetUrl")
        if stylesheet is not None and (
            not isinstance(stylesheet, str)
            or len(stylesheet) > 512
            or not _PROBE_PATH.fullmatch(stylesheet)
        ):
            raise ContractError(
                "cssProbeStylesheetUrl must be a path relative to the plan request URL, "
                "without scheme, leading slash or dot segments"
            )
        return cls(
            ice_servers=tuple(IceServer.from_dict(s) for s in data.get("iceServers", ())),
            resolver_probe_url=data.get("resolverProbeUrl"),
            css_probe_stylesheet_url=stylesheet,
        )


@dataclass(frozen=True, slots=True)
class CollectionPlan:
    plan_id: str
    mode: str
    reason: str
    collect: tuple[str, ...]
    issued_at: str
    expires_at: str
    lock_ttl_ms: int | None = None
    probes: ProbeParameters | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> CollectionPlan:
        mode = _choice(data, "mode", PLAN_MODES)
        collect = tuple(_field(data, "collect", list))
        unknown = [signal_id for signal_id in collect if signal_id not in SIGNALS]
        if unknown:
            raise ContractError(f"unknown signal ids in plan: {unknown}")
        if mode in {"heartbeat", "none"} and collect:
            raise ContractError(f"{mode} plans must not list signals")
        if mode in {"full", "delta"} and not collect:
            raise ContractError(f"{mode} plans must list the signals to collect")
        probes = data.get("probes")
        return cls(
            plan_id=_field(data, "planId", str),
            mode=mode,
            reason=_field(data, "reason", str),
            collect=collect,
            issued_at=_field(data, "issuedAt", str),
            expires_at=_field(data, "expiresAt", str),
            lock_ttl_ms=data.get("lockTtlMs"),
            probes=ProbeParameters.from_dict(probes) if probes is not None else None,
        )
