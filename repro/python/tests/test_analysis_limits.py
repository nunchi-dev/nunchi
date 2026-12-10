"""The analysis of the cross-component vectors keeps the limits on the documents it produces
(docs/specs/evidence-bundle.md, "Limits on bundle files"): no file past 64 levels or 64 MiB, one
analysis at most 32 MiB, and a value from a record embedded in full only up to 4 KiB, or 256 bytes
as an adapter's component, otherwise in digest form.

These are the documents of the analysis package's latest suite: derived/fingerprints.json,
derived/anomalies.json and derived/adapters.json. The index/ parts follow their producer.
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
from nunchi_analysis.recompute import ADAPTERS_FILE, ANOMALIES_FILE, FINGERPRINTS_FILE, recompute

from nunchi_repro.assemble import MAX_PAYLOAD_DEPTH, assemble
from nunchi_repro.bundle import MAX_JSON_DEPTH, MAX_JSON_FILE_BYTES, Bundle, json_depth_ok
from nunchi_repro.canonical import canonical_bytes

MAX_ANALYSIS_BYTES = 32 * 1024 * 1024
MAX_INLINE_BYTES = 4 * 1024
# An adapter's component and its digest follow the visitor report's rule instead
# (docs/specs/visitor-report.md, "Components"). The text of its gaps and a rule's params are cut.
MAX_COMPONENT_BYTES = 256
MAX_TEXT_CHARACTERS = 256
MAX_TEXT_ITEMS = 64
RECEIVED = ["2026-12-03T00:00:01.000Z"]


def is_digest_form(value: Any, path: str = FINGERPRINTS_FILE) -> bool:
    """Whether ``value`` is ``{"$digest": <hex>, "bytes": <size>}`` and nothing else, as the
    document at ``path`` writes it: the whole SHA-256, or half of it in the adapters' document."""
    digits = 32 if path == ADAPTERS_FILE else 64
    return (
        isinstance(value, dict)
        and value.keys() == {"$digest", "bytes"}
        and isinstance(value["$digest"], str)
        and re.fullmatch(f"[0-9a-f]{{{digits}}}", value["$digest"]) is not None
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


def embedded_values(path: str, document: Any) -> Iterator[tuple[str, Any, int]]:
    """The values from records that a document embeds, with the most bytes of one in full: the
    components of the layers and the error names of the signals in fingerprints.json, the values
    that rules cite in anomalies.json, the components of the adapters in adapters.json."""
    if path == FINGERPRINTS_FILE:
        for layer, entry in document.get("layers", {}).items():
            for name, value in entry.get("components", {}).items():
                yield f"/layers/{layer}/components/{name}", value, MAX_INLINE_BYTES
        for signal, contexts in document.get("signals", {}).items():
            for ctx, entry in contexts.items():
                if "err" in entry:
                    yield f"/signals/{signal}/{ctx}/err", entry["err"], MAX_INLINE_BYTES
    if path == ANOMALIES_FILE:
        for index, result in enumerate(document.get("results", [])):
            for number, citation in enumerate(result["evidence"]):
                yield f"/results/{index}/evidence/{number}", citation["value"], MAX_INLINE_BYTES
    if path == ADAPTERS_FILE:
        for index, entry in enumerate(document.get("adapters", [])):
            for name, value in entry.get("components", {}).items():
                yield f"/adapters/{index}/components/{name}", value, MAX_COMPONENT_BYTES


def display_values(path: str, document: Any) -> Iterator[tuple[str, Any]]:
    """What a document holds for display: the gaps that adapters.json lists, and the params of
    the rules and of the verdicts' evidence in anomalies.json."""
    if path == ADAPTERS_FILE:
        for index, entry in enumerate(document.get("adapters", [])):
            for number, gap in enumerate(entry.get("missing", [])):
                for name in ("field", "detail"):
                    if name in gap:
                        yield f"/adapters/{index}/missing/{number}/{name}", gap[name]
    if path == ANOMALIES_FILE:
        rows = [("/results", document.get("results", []))]
        for verdict, entry in document.get("verdicts", {}).items():
            rows.append((f"/verdicts/{verdict}/evidence", entry["evidence"]))
        for pointer, items in rows:
            for index, item in enumerate(items):
                yield from walk(item["params"], f"{pointer}/{index}/params")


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
            if isinstance(value, dict) and "$digest" in value and not is_digest_form(value, path):
                problems.append(f"{path}{pointer}: a malformed digest form")
        for pointer, value, limit in embedded_values(path, document):
            size = len(canonical_bytes(value))
            if size > limit and not is_digest_form(value, path):
                problems.append(f"{path}{pointer}: {size} bytes embedded in full")
        for pointer, value in display_values(path, document):
            if isinstance(value, str) and len(value) > MAX_TEXT_CHARACTERS:
                problems.append(f"{path}{pointer}: {len(value)} characters of text")
            if isinstance(value, list) and len(value) > MAX_TEXT_ITEMS:
                problems.append(f"{path}{pointer}: {len(value)} items")
    return problems


def analyse(root: Path) -> dict[str, bytes]:
    """The documents the analysis package builds from the bundle at ``root``."""
    return recompute(root).files()


def analysed(payload: dict[str, Any], folder: Path) -> tuple[Bundle, dict[str, bytes]]:
    """The bundle assembled from ``payload`` and the documents of its analysis, sealed into it."""
    raw = assemble([payload], received_at=RECEIVED, origin="lab", server=SERVER).write(
        folder / "raw"
    )
    files = analyse(raw.root)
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
    assert {FINGERPRINTS_FILE, ANOMALIES_FILE, ADAPTERS_FILE} <= files.keys()
    assert analysis_problems(files) == []
    # Sealed into the bundle, the documents verify and read back, and analysing it again gives
    # the same ones.
    assert sealed.verify().ok
    for path, data in files.items():
        assert sealed.read_document(path) == data
    assert analyse(sealed.root) == files


def test_the_analysis_holds_the_values_of_the_vectors(tmp_path: Path) -> None:
    # The check above would pass on documents that hold none of the vectors' extreme values. The
    # adapters copy the deep languages in full, so their document nests as deep as the payload.
    _, files = analysed(payload_depth.payload(), tmp_path / "depth")
    assert not json_depth_ok(files[ADAPTERS_FILE].decode("utf-8"), MAX_PAYLOAD_DEPTH - 1)
    # Rules cite the user agent of 16 MiB in digest form.
    payload = VECTORS["payload-size-16mib"]()
    _, files = analysed(payload, tmp_path / "size")
    canonical = canonical_bytes(payload["signals"][0]["raw"]["userAgent"])
    digest = {"$digest": hashlib.sha256(canonical).hexdigest(), "bytes": len(canonical)}
    document = json.loads(files[ANOMALIES_FILE])
    assert digest in [value for _, value, _ in embedded_values(ANOMALIES_FILE, document)]


def test_the_adapters_digest_a_large_component(tmp_path: Path) -> None:
    # They read no record over 128 KiB, so not the vector's user agent of 16 MiB. One of 100 KB
    # they digest as the visitor report does: the first half of the SHA-256 of the adapter's id,
    # a zero byte and the canonical value.
    payload = collect_limits.payload(100 * 1024)
    _, files = analysed(payload, tmp_path)
    canonical = canonical_bytes(payload["signals"][0]["raw"]["userAgent"])
    digests = {
        entry["id"]: value["$digest"]
        for entry in json.loads(files[ADAPTERS_FILE])["adapters"]
        for value in entry["components"].values()
        if is_digest_form(value, ADAPTERS_FILE) and value["bytes"] == len(canonical)
    }
    assert digests
    assert digests == {
        adapter: hashlib.sha256(adapter.encode() + b"\0" + canonical).hexdigest()[:32]
        for adapter in digests
    }


def test_the_analysis_digests_a_large_cited_value(tmp_path: Path) -> None:
    # Neither vector makes fingerprints.json embed a value over 4 KiB. A time zone of that size,
    # which the device layer cites, must come out in digest form.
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
    half = {"$digest": "ab" * 16, "bytes": 300}
    gaps = [{"field": "f" * 257, "detail": "d" * 256}, {"detail": "d" * 257}]
    components = {"digested": half, "whole digest": digest, "large": "x" * 255, "small": "x" * 254}
    cited = [{"value": digest}, {"value": "x" * 4094}, {"value": "x" * 4095}]
    rule = {"evidence": cited, "params": {"token": "t" * 257, "fonts": ["f"] * 64}}
    item = {"params": {"fonts": ["f" * 256, "f" * 257], "lists": ["l"] * 65}}
    anomalies = {"results": [rule], "verdicts": {"bot": {"evidence": [item]}}}
    deep = b"[" * (MAX_JSON_DEPTH + 1) + b"]" * (MAX_JSON_DEPTH + 1)
    files = {
        ADAPTERS_FILE: canonical_bytes({"adapters": [{"components": components, "missing": gaps}]}),
        ANOMALIES_FILE: canonical_bytes(anomalies) + b"\n",
        FINGERPRINTS_FILE: canonical_bytes(document) + b"\n",
        "derived/deep.json": deep + b"\n",
        "derived/large.json": b'"' + b"x" * MAX_JSON_FILE_BYTES + b'"',
    }
    total = sum(len(data) for data in files.values())
    assert analysis_problems(files) == [
        f"the analysis holds {total} bytes, more than 32 MiB",
        f"{ADAPTERS_FILE}/adapters/0/components/whole digest: a malformed digest form",
        f"{ADAPTERS_FILE}/adapters/0/components/large: 257 bytes embedded in full",
        f"{ADAPTERS_FILE}/adapters/0/missing/0/field: 257 characters of text",
        f"{ADAPTERS_FILE}/adapters/0/missing/1/detail: 257 characters of text",
        f"{ANOMALIES_FILE}/results/0/evidence/2: 4097 bytes embedded in full",
        f"{ANOMALIES_FILE}/results/0/params/token: 257 characters of text",
        f"{ANOMALIES_FILE}/verdicts/bot/evidence/0/params/fonts/1: 257 characters of text",
        f"{ANOMALIES_FILE}/verdicts/bot/evidence/0/params/lists: 65 items",
        "derived/deep.json: nested deeper than 64 levels",
        f"{FINGERPRINTS_FILE}/note: a malformed digest form",
        f"{FINGERPRINTS_FILE}/layers/deviceFP/components/os: 4099 bytes embedded in full",
        f"{FINGERPRINTS_FILE}/signals/env.navigator/window/err: 4099 bytes embedded in full",
        f"derived/large.json: {MAX_JSON_FILE_BYTES + 2} bytes, more than 64 MiB",
    ]
