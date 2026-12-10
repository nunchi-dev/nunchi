"""Assembles evidence bundles from collect payloads, for lab runs and synthetic cohorts.

Mirrors the ingest rules of ``docs/specs/dedup.md``: one segment per ``payloadId`` (a repeated
``payloadId`` is a duplicate and adds nothing; an id that is not a lowercase UUID is refused),
signal results appended to ``client/signals.jsonl`` in segment order, blobs stored once by
SHA-256 under the name their media type gives (``docs/specs/evidence-bundle.md``, "Client
files"), and an upload that never reached the bundle listed in ``missingBlobs``
(nunchi-dev/nunchi#46). Each accepted payload envelope is also kept under ``client/payloads/``
so that every segment can be replayed on its own (``docs/specs/evidence-bundle.md``, "Payload
envelopes").
A payload that ingest refuses for its size or depth, or one that would take its session past
the session limits, is refused as ingest refuses it (``docs/specs/collect-payload.md``,
"Limits", PR #49).
"""

from __future__ import annotations

import base64
from collections.abc import Mapping, Sequence
from typing import Any

from nunchi_repro.bundle import Bundle, BundleError, BundleWriter, file_digest, json_depth_ok
from nunchi_repro.canonical import canonical_bytes

__all__ = [
    "BLOB_EXTENSIONS",
    "CONSENT_LEVELS",
    "MAX_BODY_BYTES",
    "MAX_PAYLOAD_DEPTH",
    "MAX_SESSION_BYTES",
    "MAX_SESSION_PAYLOADS",
    "assemble",
    "blob_path",
    "reingest",
]

# A payload nests arrays and objects at most 56 levels deep; ingest answers a deeper one with 400
# before it stores anything. The bundle files written from it then stay within 64 levels, which
# leaves 8 for documents that embed its raw values (docs/specs/evidence-bundle.md).
MAX_PAYLOAD_DEPTH = 56

# A request body holds at most 16 MiB decompressed, and the payloads of one session at most 64
# payloads and 16 MiB together; ingest answers a payload past either limit with 413 (session-full
# when the session has no room left for it). A body counts at the larger of its decompressed
# size and its canonical size. A payload given here has only the canonical one, and the SDK's
# bodies are canonical already.
MAX_BODY_BYTES = 16 * 1024 * 1024
MAX_SESSION_PAYLOADS = 64
MAX_SESSION_BYTES = 16 * 1024 * 1024

# The consent tiers, lowest first. A payload that names none was collected at T1.
CONSENT_LEVELS = ("T0", "T1", "T2", "T3", "T4")
DEFAULT_CONSENT_LEVEL = "T1"

# The file extension of a client blob by its media type, exactly as declared; any other media type
# gives .bin. Every writer of a bundle uses these names, ingest included, because a replay compares
# files by path (docs/specs/evidence-bundle.md, "Client files").
BLOB_EXTENSIONS = {
    "image/png": "png",
    "application/vnd.nunchi.rgba8": "rgba",
    "application/vnd.nunchi.pcm-f32le": "f32",
    "application/vnd.nunchi.f32le": "f32",
    "application/vnd.nunchi.events-f64le": "f64",
    "audio/wav": "wav",
    "application/json": "json",
    "application/x-ndjson": "jsonl",
    "text/plain": "txt",
    "application/sdp": "sdp",
}


def blob_path(sha256: str, media_type: str) -> str:
    return f"client/blobs/{sha256}.{BLOB_EXTENSIONS.get(media_type, 'bin')}"


def _without_inline_data(payload: Mapping[str, Any]) -> dict[str, Any]:
    """The payload as its envelope stores it: without the ``data`` of its inline blobs, which are
    files of the bundle. Like any other member, ``data`` that a client sends with an upload is
    kept, as ingest keeps it."""
    stored = dict(payload)
    if "blobs" in stored:
        stored["blobs"] = [
            {
                key: value
                for key, value in blob.items()
                if key != "data" or blob.get("encoding") != "base64"
            }
            for blob in stored["blobs"]
        ]
    return stored


def assemble(
    payloads: Sequence[Mapping[str, Any]],
    *,
    received_at: Sequence[str],
    origin: str,
    server: Mapping[str, str],
    env: Mapping[str, Any] | None = None,
    algorithms: Mapping[str, str] | None = None,
    retain_until: str | None = None,
    blob_store: Mapping[str, bytes] | None = None,
    store_payloads: bool = True,
    missing: Mapping[str, str] | None = None,
    accepted: bool = False,
) -> BundleWriter:
    """Builds a bundle writer from payloads in arrival order (``received_at`` per payload).

    A blob declared with encoding upload whose content ``blob_store`` lacks is listed in
    ``missingBlobs`` with its reason from ``missing`` (by SHA-256), not-received by default.

    ``accepted`` is for the payloads of a stored bundle, which ingest took before
    (:func:`reingest`). What a lab run must not send or mix is then no error, because the client
    chose it and could otherwise make its own bundle unreadable: a ``blobRef`` that its payload
    does not declare, which is a gap of that one record (nunchi-dev/nunchi#46), a heartbeat with
    records, several registry or collector versions, or a blob of another size than declared.
    """
    if not payloads:
        raise BundleError("at least one payload is needed")
    if len(received_at) != len(payloads):
        raise BundleError("received_at needs one timestamp per payload")
    first = payloads[0]
    sids = {payload["sid"] for payload in payloads}
    if len(sids) != 1:
        raise BundleError(f"payloads belong to several sessions: {sorted(sids)}")
    registry_versions = {payload["registryVersion"] for payload in payloads}
    if len(registry_versions) != 1 and not accepted:
        raise BundleError(f"payloads use several registry versions: {sorted(registry_versions)}")

    permissions: list[str] = []
    for payload in payloads:
        for permission in payload.get("grantedPermissions", ()):
            if permission not in permissions:
                permissions.append(permission)
    writer = BundleWriter(
        session_id=first["sid"],
        created_at=received_at[0],
        consent_level=CONSENT_LEVELS[0],  # raised to the highest of the payloads' below
        registry_version=first["registryVersion"],
        sdk=first["sdk"],
        server=server,
        origin=origin,
        algorithms=algorithms,
        env=env,
        retain_until=retain_until,
        granted_permissions=tuple(permissions),
    )
    lines: list[bytes] = []
    media_types: dict[str, str] = {}  # of each blob, from its first declaration
    session_bytes = 0
    for payload, timestamp in zip(payloads, received_at, strict=True):
        payload_id = payload["payloadId"]
        body = canonical_bytes(payload)
        if len(body) > MAX_BODY_BYTES:
            raise BundleError(
                f"payload {payload_id} is {len(body)} bytes, more than the {MAX_BODY_BYTES} a "
                "request body may hold, which ingest answers with 413"
            )
        if not json_depth_ok(body.decode("utf-8"), MAX_PAYLOAD_DEPTH):
            raise BundleError(
                f"payload {payload_id} nests deeper than {MAX_PAYLOAD_DEPTH} levels, "
                "which ingest answers with 400"
            )
        if all(segment["payloadId"] != payload_id for segment in writer.segments):
            # A new payload, not a repeated send of a stored one: it needs room in the session.
            if len(writer.segments) >= MAX_SESSION_PAYLOADS:
                raise BundleError(
                    f"payload {payload_id} would be payload {len(writer.segments) + 1} of its "
                    f"session, which holds {MAX_SESSION_PAYLOADS}: ingest answers 413 session-full"
                )
            if session_bytes + len(body) > MAX_SESSION_BYTES:
                raise BundleError(
                    f"payload {payload_id} would take its session to {session_bytes + len(body)} "
                    f"bytes, more than the {MAX_SESSION_BYTES} it holds: ingest answers 413 "
                    "session-full"
                )
            session_bytes += len(body)
        added = writer.add_segment(
            payload["payloadId"],
            payload["mode"],
            timestamp,
            plan_id=payload.get("planId"),
            attempt=payload.get("attempt"),
        )
        if not added:
            continue  # duplicate send of an already ingested payload
        level = _consent_level(payload)
        writer.consent_level = max(writer.consent_level, level, key=CONSENT_LEVELS.index)
        if not accepted:
            _check_new(payload)
        for result in payload.get("signals", ()):
            if not accepted or result["id"] not in writer.collectors:
                writer.add_collector(result["id"], result["v"])
            lines.append(canonical_bytes(result) + b"\n")
        for blob in payload.get("blobs", ()):
            digest = blob["sha256"]
            media_type = media_types.setdefault(digest, blob["mediaType"])
            data = _blob_bytes(blob, blob_store)
            if data is None:
                reason = (missing or {}).get(digest, "not-received")
                writer.add_missing_blob(digest, blob["bytes"], media_type, reason)
                continue
            if file_digest(data) != digest or not (accepted or len(data) == blob["bytes"]):
                raise BundleError(f"blob {blob['ref']} does not match its sha256 or size")
            path = blob_path(digest, media_type)
            writer.add_file(path, data, media_type=media_type, role="client-blob")
        if store_payloads:
            writer.add_json(
                f"client/payloads/{payload['payloadId']}.json",
                _without_inline_data(payload),
                role="client-raw",
            )
    # Listed in every bundle with a segment, and empty when no payload carries a record.
    writer.add_file(
        "client/signals.jsonl",
        b"".join(lines),
        media_type="application/x-ndjson",
        role="client-raw",
    )
    return writer


def _check_new(payload: Mapping[str, Any]) -> None:
    """Refuses a payload that contradicts itself: a heartbeat with records, or a record whose
    ``blobRefs`` name a blob the payload does not declare."""
    if payload["mode"] == "heartbeat" and payload.get("signals"):
        raise BundleError(f"heartbeat payload {payload['payloadId']} carries signals")
    refs = {blob["ref"] for blob in payload.get("blobs", ())}
    for result in payload.get("signals", ()):
        undeclared = [ref for ref in result.get("blobRefs", ()) if ref not in refs]
        if undeclared:
            raise BundleError(
                f"{result['id']} in payload {payload['payloadId']} references blobs the "
                f"payload does not carry: {undeclared}"
            )


def _consent_level(payload: Mapping[str, Any]) -> str:
    """The highest tier the visitor had consented to when the payload was collected."""
    level = payload.get("consentLevel", DEFAULT_CONSENT_LEVEL)
    if level not in CONSENT_LEVELS:
        raise BundleError(f"payload {payload['payloadId']}: unknown consentLevel {level!r}")
    return level


def _blob_bytes(blob: Mapping[str, Any], blob_store: Mapping[str, bytes] | None) -> bytes | None:
    """A blob's content, or None for an upload that never reached the bundle. An inline blob
    always comes with its payload."""
    if blob.get("encoding") == "base64" and "data" in blob:
        return base64.b64decode(blob["data"], validate=True)
    if blob_store is not None and blob["sha256"] in blob_store:
        return blob_store[blob["sha256"]]
    if blob.get("encoding") == "upload":
        return None
    raise BundleError(f"content of blob {blob['ref']} ({blob['sha256']}) is not available")


def reingest(bundle: Bundle) -> BundleWriter:
    """Rebuilds the client part of a bundle by ingesting its stored payloads again.

    This is the reference for the ingest replay mode of ``docs/specs/evidence-bundle.md``: the
    payload envelopes go through the ingest rules segment by segment, with the original
    ``receivedAt`` times, and give back every file under ``client/`` byte for byte and the same
    ``segments`` and ``missingBlobs`` (compare with :func:`nunchi_repro.bundle.client_part`).

    Nothing else is rebuilt, so the result holds no network or derived files: the envelopes do
    not carry the original connections, and derived files follow from both parts (recompute).
    ``createdAt`` is the first segment's ``receivedAt``, which may be later than the original's.
    """
    payloads = bundle.payloads()
    if not payloads:
        raise BundleError("the bundle stores no payload envelopes (client/payloads/)")
    manifest = bundle.manifest
    segments = {segment["payloadId"]: segment for segment in manifest.get("segments", ())}
    missing = [p["payloadId"] for p in payloads if p["payloadId"] not in segments]
    if missing:
        raise BundleError(f"payloads without a segment: {missing}")
    blob_store = {
        entry["sha256"]: bundle.read(path)
        for path, entry in bundle.file_entries.items()
        if entry["role"] == "client-blob"
    }
    return assemble(
        payloads,
        received_at=[segments[p["payloadId"]]["receivedAt"] for p in payloads],
        origin=manifest.get("origin", "lab"),
        server=manifest["server"],
        env=manifest.get("env"),
        retain_until=manifest.get("retainUntil"),
        blob_store=blob_store,
        missing={blob["sha256"]: blob["reason"] for blob in manifest.get("missingBlobs", ())},
        accepted=True,
    )
