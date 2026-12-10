"""Writes repro/fixtures/client-part.vectors.json: the payloads of some sessions, and the client
part of the bundle that every writer must make of each (docs/specs/evidence-bundle.md, "Client
files" and "Payload envelopes").

Ingest (server/internal/ingest) and nunchi_repro.assemble write bundles independently, and a replay
compares the two file by file, by path. Both therefore have to agree on the extension of every
blob, on the declaration that counts when a blob has several, and on client/signals.jsonl when no
payload carries a record. The expected files follow from the spec's rules, spelled out here: they
are not what either writer gave.

Run ``uv run python tests/client_part_vectors.py`` in repro/python to regenerate the file.
"""

from __future__ import annotations

import base64
import hashlib
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from nunchi_repro.canonical import canonical_bytes

VECTORS = Path(__file__).resolve().parents[2] / "fixtures" / "client-part.vectors.json"

# The extension of every media type that has one, and media types that give .bin: one that has
# none, one with parameters and one in another letter case.
EXTENSIONS = {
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
    "application/octet-stream": "bin",
    "image/webp": "bin",
    "text/plain;charset=utf-8": "bin",
    "IMAGE/PNG": "bin",
}


def blob(content: str, media_type: str, *, upload: bool = False) -> dict[str, Any]:
    """A payload's declaration of a blob, inline unless it is to be uploaded."""
    data = content.encode("utf-8")
    digest = hashlib.sha256(data).hexdigest()
    entry = {"ref": digest, "sha256": digest, "mediaType": media_type, "bytes": len(data)}
    if upload:
        return entry | {"encoding": "upload"}
    return entry | {"encoding": "base64", "data": base64.b64encode(data).decode("ascii")}


def record(ctx: str, blobs: Sequence[dict[str, Any]] = ()) -> dict[str, Any]:
    result = {
        "id": "env.navigator",
        "v": 1,
        "ctx": ctx,
        "ok": True,
        "err": None,
        "ms": 0.5,
        "raw": {"platform": "Linux x86_64"},
        "runs": 1,
    }
    return result | ({"blobRefs": [entry["ref"] for entry in blobs]} if blobs else {})


def payload(
    session: int,
    number: int,
    mode: str,
    signals: Sequence[dict[str, Any]] = (),
    blobs: Sequence[dict[str, Any]] = (),
    **members: Any,
) -> dict[str, Any]:
    value: dict[str, Any] = {
        "payloadVersion": 1,
        "sid": f"lab_{session:016x}",
        "nonce": f"n_{session:08x}{number:08x}",
        "payloadId": f"00000000-0000-4000-8000-{session:06d}{number:06d}",
        "attempt": 1,
        "mode": mode,
        "envDigest": hashlib.sha256(b"nunchi client part vectors").hexdigest(),
        "sdk": {"buildHash": "vector", "version": "0.0.0"},
        "registryVersion": "0.3.0",
        "consentLevel": "T1",
        "startedAt": f"2026-12-03T00:00:{number:02d}.000Z",
        "signals": list(signals),
    }
    if blobs:
        value["blobs"] = list(blobs)
    return value | members


def case(
    name: str,
    payloads: Sequence[dict[str, Any]],
    held: Sequence[tuple[str, str, str]] = (),
    missing: Sequence[tuple[str, str]] = (),
) -> dict[str, Any]:
    """A session and its client part: ``held`` lists the content, media type and extension of the
    blobs the bundle holds, ``missing`` the content and media type of those it lacks."""

    def entry(path: str, data: bytes, media_type: str, role: str) -> dict[str, Any]:
        return {
            "path": path,
            "sha256": hashlib.sha256(data).hexdigest(),
            "mediaType": media_type,
            "bytes": len(data),
            "role": role,
        }

    received = [f"2026-12-03T00:00:{number:02d}.500Z" for number in range(1, len(payloads) + 1)]
    lines = [canonical_bytes(result) + b"\n" for item in payloads for result in item["signals"]]
    files = [
        entry("client/signals.jsonl", b"".join(lines), "application/x-ndjson", "client-raw"),
    ]
    for item in payloads:
        stored = dict(item)
        if "blobs" in item:
            stored["blobs"] = [
                {
                    key: value
                    for key, value in declared.items()
                    if key != "data" or declared["encoding"] == "upload"
                }
                for declared in item["blobs"]
            ]
        path = f"client/payloads/{item['payloadId']}.json"
        files.append(entry(path, canonical_bytes(stored) + b"\n", "application/json", "client-raw"))
    for content, media_type, extension in held:
        data = content.encode("utf-8")
        path = f"client/blobs/{hashlib.sha256(data).hexdigest()}.{extension}"
        files.append(entry(path, data, media_type, "client-blob"))
    absent = [
        {
            "sha256": hashlib.sha256(content.encode("utf-8")).hexdigest(),
            "bytes": len(content.encode("utf-8")),
            "mediaType": media_type,
            "reason": "not-received",
        }
        for content, media_type in missing
    ]
    return {
        "name": name,
        "payloads": [
            {"receivedAt": at, "payload": item} for at, item in zip(received, payloads, strict=True)
        ],
        "files": sorted(files, key=lambda item: item["path"]),
        "segments": [
            {
                "payloadId": item["payloadId"],
                "mode": item["mode"],
                **({"planId": item["planId"]} if "planId" in item else {}),
                "receivedAt": at,
                "attempt": item["attempt"],
            }
            for at, item in zip(received, payloads, strict=True)
        ],
        "missingBlobs": sorted(absent, key=lambda item: item["sha256"]),
    }


def cases() -> list[dict[str, Any]]:
    typed = [
        (f"blob {number}", media_type, extension)
        for number, (media_type, extension) in enumerate(EXTENSIONS.items(), start=1)
    ]
    declared = [blob(content, media_type) for content, media_type, _ in typed]
    png, wav = "declared as image/png last", "declared as audio/wav first"
    lost, late = "never uploaded", "uploaded never, sent inline later"
    uploaded, inline = blob(lost, "image/png", upload=True), blob(lost, "image/png")
    return [
        case(
            "every media type",
            [payload(1, 1, "full", [record("window", declared)], declared)],
            held=typed,
        ),
        case(
            "the first declaration of a blob counts",
            [
                payload(
                    2,
                    1,
                    "full",
                    [record("window"), record("worker")],
                    [
                        blob(png, "application/octet-stream"),
                        blob(png, "image/png"),
                        blob(wav, "audio/wav"),
                    ],
                ),
                payload(
                    2,
                    2,
                    "delta",
                    [record("window")],
                    [blob(wav, "application/json"), blob(png, "image/png")],
                    planId="p_0000000000000002",
                    attempt=2,
                ),
            ],
            held=[(png, "application/octet-stream", "bin"), (wav, "audio/wav", "wav")],
        ),
        case(
            "no payload carries a record",
            [payload(3, 1, "heartbeat"), payload(3, 2, "heartbeat")],
        ),
        case(
            "uploads that never arrive",
            [
                payload(
                    4,
                    1,
                    "full",
                    [record("window")],
                    [
                        blob(lost, "image/png", upload=True),
                        blob(late, "application/vnd.nunchi.rgba8", upload=True),
                    ],
                ),
                payload(
                    4,
                    2,
                    "delta",
                    [record("worker")],
                    [blob(lost, "image/webp", upload=True), blob(late, "application/json")],
                ),
            ],
            held=[(late, "application/vnd.nunchi.rgba8", "rgba")],
            missing=[(lost, "image/png")],
        ),
        # The payload schema allows it. Only an inline blob's data is a file of its own, so only
        # that is left out of the envelope.
        case(
            "an upload that carries data",
            [payload(5, 1, "full", [record("window")], [uploaded | {"data": inline["data"]}])],
            missing=[(lost, "image/png")],
        ),
    ]


def build() -> dict[str, Any]:
    return {
        "description": (
            "Sessions, each with the client part that every writer of a bundle must make of its "
            "payloads (docs/specs/evidence-bundle.md, Client files and Payload envelopes); "
            "written by repro/python/tests/client_part_vectors.py. Ingest takes the payloads in "
            "order, each received at receivedAt (in replay mode: X-Nunchi-Received-At), and no "
            "upload. The manifest must then hold exactly files (its entries under client/, in "
            "path order, without occurrences), segments and missingBlobs (left out of a manifest "
            "when empty)."
        ),
        "cases": cases(),
    }


def text() -> str:
    return json.dumps(build(), indent=2) + "\n"


if __name__ == "__main__":
    VECTORS.write_text(text(), encoding="utf-8", newline="\n")
    sys.stdout.write(f"wrote {VECTORS}\n")
