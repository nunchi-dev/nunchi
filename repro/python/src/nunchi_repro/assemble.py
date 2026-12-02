"""Assembles evidence bundles from collect payloads, for lab runs and synthetic cohorts.

Mirrors the ingest rules of ``docs/specs/dedup.md``: one segment per ``payloadId`` (a repeated
``payloadId`` is a duplicate and adds nothing; an id that is not a lowercase UUID is refused),
signal results appended to ``client/signals.jsonl`` in segment order, blobs stored once by
SHA-256. Each accepted payload envelope is also kept under ``client/payloads/`` so that every
segment can be replayed on its own (``docs/specs/evidence-bundle.md``, "Payload envelopes").
"""

from __future__ import annotations

import base64
from collections.abc import Mapping, Sequence
from typing import Any

from nunchi_repro.bundle import Bundle, BundleError, BundleWriter, file_digest
from nunchi_repro.canonical import canonical_bytes

__all__ = ["BLOB_EXTENSIONS", "assemble", "blob_path", "reingest"]

BLOB_EXTENSIONS = {
    "application/vnd.nunchi.pcm-f32le": "f32",
    "application/vnd.nunchi.rgba8": "rgba",
    "image/png": "png",
    "application/json": "json",
    "application/octet-stream": "bin",
}


def blob_path(sha256: str, media_type: str) -> str:
    return f"client/blobs/{sha256}.{BLOB_EXTENSIONS.get(media_type, 'bin')}"


def _without_inline_data(payload: Mapping[str, Any]) -> dict[str, Any]:
    stored = dict(payload)
    if "blobs" in stored:
        stored["blobs"] = [
            {key: value for key, value in blob.items() if key != "data"} for blob in stored["blobs"]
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
) -> BundleWriter:
    """Builds a bundle writer from payloads in arrival order (``received_at`` per payload)."""
    if not payloads:
        raise BundleError("at least one payload is needed")
    if len(received_at) != len(payloads):
        raise BundleError("received_at needs one timestamp per payload")
    first = payloads[0]
    sids = {payload["sid"] for payload in payloads}
    if len(sids) != 1:
        raise BundleError(f"payloads belong to several sessions: {sorted(sids)}")
    registry_versions = {payload["registryVersion"] for payload in payloads}
    if len(registry_versions) != 1:
        raise BundleError(f"payloads use several registry versions: {sorted(registry_versions)}")

    permissions: list[str] = []
    for payload in payloads:
        for permission in payload.get("grantedPermissions", ()):
            if permission not in permissions:
                permissions.append(permission)
    writer = BundleWriter(
        session_id=first["sid"],
        created_at=received_at[0],
        consent_level=first.get("consentLevel", "T1"),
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
    for payload, timestamp in zip(payloads, received_at, strict=True):
        accepted = writer.add_segment(
            payload["payloadId"],
            payload["mode"],
            timestamp,
            plan_id=payload.get("planId"),
            attempt=payload.get("attempt"),
        )
        if not accepted:
            continue  # duplicate send of an already ingested payload
        if payload["mode"] == "heartbeat" and payload.get("signals"):
            raise BundleError(f"heartbeat payload {payload['payloadId']} carries signals")
        for result in payload.get("signals", ()):
            writer.add_collector(result["id"], result["v"])
            lines.append(canonical_bytes(result) + b"\n")
        for blob in payload.get("blobs", ()):
            data = _blob_bytes(blob, blob_store)
            if file_digest(data) != blob["sha256"] or len(data) != blob["bytes"]:
                raise BundleError(f"blob {blob['ref']} does not match its sha256 or size")
            path = blob_path(blob["sha256"], blob["mediaType"])
            writer.add_file(path, data, media_type=blob["mediaType"], role="client-blob")
        if store_payloads:
            writer.add_json(
                f"client/payloads/{payload['payloadId']}.json",
                _without_inline_data(payload),
                role="client-raw",
            )
    if lines:
        writer.add_file(
            "client/signals.jsonl",
            b"".join(lines),
            media_type="application/x-ndjson",
            role="client-raw",
        )
    return writer


def _blob_bytes(blob: Mapping[str, Any], blob_store: Mapping[str, bytes] | None) -> bytes:
    if blob.get("encoding") == "base64" and "data" in blob:
        return base64.b64decode(blob["data"], validate=True)
    if blob_store is not None and blob["sha256"] in blob_store:
        return blob_store[blob["sha256"]]
    raise BundleError(f"content of blob {blob['ref']} ({blob['sha256']}) is not available")


def reingest(bundle: Bundle) -> BundleWriter:
    """Rebuilds a bundle by ingesting its stored payloads again, segment by segment.

    Client files are regenerated from the payload envelopes with the original ``receivedAt``
    times; network and derived files are carried over. A bundle written by a conforming ingest
    comes back bit-for-bit (same manifest, same Merkle root): the reference for replaying stored
    payloads through the server's ingest (``nunchi-replay ingest``).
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
    writer = assemble(
        payloads,
        received_at=[segments[p["payloadId"]]["receivedAt"] for p in payloads],
        origin=manifest.get("origin", "lab"),
        server=manifest["server"],
        env=manifest.get("env"),
        algorithms=manifest.get("algorithms"),
        retain_until=manifest.get("retainUntil"),
        blob_store=blob_store,
    )
    for path, entry in bundle.file_entries.items():
        if entry["role"] in {"network-raw", "derived-cache"}:
            writer.add_file(
                path,
                bundle.read(path),
                media_type=entry["mediaType"],
                role=entry["role"],
                occurrences=entry.get("occurrences", 1),
            )
    return writer
