"""The analysis of the cross-component vectors keeps the limits on the documents it produces
(docs/specs/evidence-bundle.md, "Limits on bundle files"): no file past 64 levels or 64 MiB, one
analysis at most 32 MiB, and a value from a record embedded in full only up to 4 KiB, otherwise in
the digest form.

These are the documents W5's recompute builds today (derived/fingerprints.json). The check reads
whatever ``Derived.files()`` returns, so derived/anomalies.json joins it when a suite has rules;
the index/ parts and W9's derived/adapters.json follow their producers.
"""

import gzip
import hashlib
import json
import re
from collections.abc import Iterator, Mapping
from pathlib import Path
from typing import Any

import collect_limits
import payload_depth
import pytest
from conftest import SERVER, make_payload
from nunchi_analysis.recompute import FINGERPRINTS_FILE, recompute

from nunchi_repro.assemble import assemble
from nunchi_repro.bundle import MAX_JSON_DEPTH, MAX_JSON_FILE_BYTES, Bundle, json_depth_ok
from nunchi_repro.canonical import canonical_bytes

MAX_ANALYSIS_BYTES = 32 * 1024 * 1024
MAX_INLINE_BYTES = 4 * 1024
RECEIVED = ["2026-12-03T00:00:01.000Z"]


def is_digest_form(value: Any) -> bool:
    """Whether ``value`` is ``{"$digest": <sha256 hex>, "bytes": <size>}`` and nothing else."""
    return (
        isinstance(value, dict)
        and value.keys() == {"$digest", "bytes"}
        and isinstance(value["$digest"], str)
        and re.fullmatch(r"[0-9a-f]{64}", value["$digest"]) is not None
        and type(value["bytes"]) is int
        and value["bytes"] >= 0
    )


def walk(value: Any, pointer: str = "") -> Iterator[tuple[str, Any]]:
    yield pointer, value
    if isinstance(value, dict):
        for name, item in value.items():
            yield from walk(item, f"{pointer}/{name}")
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from walk(item, f"{pointer}/{index}")


def embedded_values(path: str, document: Any) -> Iterator[tuple[str, Any]]:
    """The values from records that a document embeds: in fingerprints.json, the components of its
    layers and the error names of its signals."""
    if path != FINGERPRINTS_FILE:
        return
    for layer, entry in document.get("layers", {}).items():
        for name, value in entry.get("components", {}).items():
            yield f"/layers/{layer}/components/{name}", value
    for signal, contexts in document.get("signals", {}).items():
        for ctx, entry in contexts.items():
            if "err" in entry:
                yield f"/signals/{signal}/{ctx}/err", entry["err"]


def analysis_problems(files: Mapping[str, bytes]) -> list[str]:
    """What in the documents of one analysis breaks a limit, empty when they keep them all."""
    problems = []
    total = sum(len(data) for data in files.values())
    if total > MAX_ANALYSIS_BYTES:
        problems.append(f"the analysis holds {total} bytes, more than 32 MiB")
    for path, data in sorted(files.items()):
        if len(data) > MAX_JSON_FILE_BYTES:
            problems.append(f"{path}: {len(data)} bytes, more than 64 MiB")
        text = data.decode("utf-8")
        if not json_depth_ok(text):
            problems.append(f"{path}: nested deeper than {MAX_JSON_DEPTH} levels")
            continue
        document = json.loads(text)
        for pointer, value in walk(document):
            if isinstance(value, dict) and "$digest" in value and not is_digest_form(value):
                problems.append(f"{path}{pointer}: a malformed digest form")
        for pointer, value in embedded_values(path, document):
            size = len(canonical_bytes(value))
            if size > MAX_INLINE_BYTES and not is_digest_form(value):
                problems.append(f"{path}{pointer}: {size} bytes embedded in full")
    return problems


def analysed(payload: dict[str, Any], folder: Path) -> tuple[Bundle, dict[str, bytes]]:
    """The bundle assembled from ``payload`` and the documents of its analysis, sealed into it."""
    raw = assemble([payload], received_at=RECEIVED, origin="lab", server=SERVER).write(
        folder / "raw"
    )
    files = recompute(raw.root).files()
    writer = assemble([payload], received_at=RECEIVED, origin="lab", server=SERVER)
    for path, data in files.items():
        writer.add_file(path, data, media_type="application/json", role="derived-cache")
    return writer.write(folder / "sealed"), files


VECTORS = {
    "payload-depth-56": payload_depth.payload,
    "payload-size-16mib": lambda: json.loads(gzip.decompress(collect_limits.VECTOR.read_bytes())),
}


@pytest.mark.parametrize("vector", VECTORS.values(), ids=VECTORS)
def test_the_analysis_of_the_vectors_keeps_the_limits(vector, tmp_path: Path) -> None:
    sealed, files = analysed(vector(), tmp_path)
    assert FINGERPRINTS_FILE in files
    assert analysis_problems(files) == []
    # Sealed into the bundle, the documents verify and read back, and recomputing gives them again.
    assert sealed.verify().ok
    for path, data in files.items():
        assert sealed.read_document(path) == data
    assert recompute(sealed.root).files() == files


def test_the_analysis_digests_a_large_cited_value(tmp_path: Path) -> None:
    # With today's suite, neither vector makes the analysis embed a value over 4 KiB. A time zone
    # of that size, which the device layer cites, must come out in digest form.
    zone = "Etc/" + "A" * 5000
    result = {
        "ctx": "window",
        "err": None,
        "id": "env.intl",
        "ms": 1.5,
        "ok": True,
        "raw": {"timeZone": zone},
        "runs": 1,
        "v": 1,
    }
    _, files = analysed(make_payload([result]), tmp_path)
    assert analysis_problems(files) == []
    components = json.loads(files[FINGERPRINTS_FILE])["layers"]["deviceFP"]["components"]
    canonical = canonical_bytes(zone)
    assert components["timeZone"] == {
        "$digest": hashlib.sha256(canonical).hexdigest(),
        "bytes": len(canonical),
    }


def test_the_check_notices_every_broken_limit() -> None:
    digest = {"$digest": "ab" * 32, "bytes": 5000}
    layers = {"deviceFP": {"components": {"timeZone": digest, "os": "x" * 4097}}}
    signals = {"env.navigator": {"window": {"ok": False, "err": "E" * 4097}}}
    document = {"layers": layers, "signals": signals, "note": {"$digest": "short", "bytes": 1}}
    deep = b"[" * (MAX_JSON_DEPTH + 1) + b"]" * (MAX_JSON_DEPTH + 1)
    files = {
        FINGERPRINTS_FILE: canonical_bytes(document) + b"\n",
        "derived/deep.json": deep + b"\n",
        "derived/large.json": b'"' + b"x" * MAX_JSON_FILE_BYTES + b'"',
    }
    total = sum(len(data) for data in files.values())
    assert analysis_problems(files) == [
        f"the analysis holds {total} bytes, more than 32 MiB",
        "derived/deep.json: nested deeper than 64 levels",
        f"{FINGERPRINTS_FILE}/note: a malformed digest form",
        f"{FINGERPRINTS_FILE}/layers/deviceFP/components/os: 4099 bytes embedded in full",
        f"{FINGERPRINTS_FILE}/signals/env.navigator/window/err: 4099 bytes embedded in full",
        f"derived/large.json: {MAX_JSON_FILE_BYTES + 2} bytes, more than 64 MiB",
    ]
