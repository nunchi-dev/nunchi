"""Derivation sha256-v1: SHA-256 of the blobs a record names, from the bytes the bundle holds."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

from synthetic import (
    audio_raw,
    canvas_raw,
    chrome_windows_session,
    evidence,
    write_bundle,
)

from nunchi_analysis.contract.models import SignalResult
from nunchi_analysis.derive import compute_derivation, reads_blobs
from nunchi_analysis.recompute import recompute
from nunchi_analysis.versioning import LATEST_SUITE, SUITES

PCM = b"synthetic-pcm:compressor"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canvas_blobs() -> dict[str, bytes]:
    """The blob bytes whose hashes ``canvas_raw`` names."""
    blobs: dict[str, bytes] = {}
    for variant in canvas_raw()["variants"]:
        if "pngSha256" in variant:
            blobs[f"{variant['name']}.png"] = f"synthetic-png:{variant['name']}".encode()
        if "rgbaSha256" in variant:
            blobs[f"{variant['name']}.rgba.bin"] = f"synthetic-rgba:{variant['name']}".encode()
    return blobs


def with_refs(record: dict[str, Any]) -> dict[str, Any]:
    """The record with ``blobRefs`` naming every hash its raw holds, as the SDK sends it."""
    raw = record["raw"]
    if record["id"] == "audio.offline.compressor":
        refs = [raw["pcmSha256"]]
    else:
        refs = sorted(
            {v[key] for v in raw["variants"] for key in ("pngSha256", "rgbaSha256") if key in v}
        )
    return {**record, "blobRefs": refs}


def session() -> list[dict[str, Any]]:
    return [
        with_refs(r) if r["id"] in {"render.canvas2d", "audio.offline.compressor"} else r
        for r in chrome_windows_session()
    ]


def record_of(signal_id: str, raw: Any, refs: list[str]) -> SignalResult:
    return SignalResult.from_dict(
        {"id": signal_id, "v": 2, "ctx": "window", "ok": True, "ms": 1.0, "runs": 1,
         "raw": raw, "blobRefs": refs}
    )  # fmt: skip


def test_derive_v6_pins_sha256_v1_and_earlier_suites_do_not() -> None:
    v6 = SUITES["derive-v6"]
    assert LATEST_SUITE in ("derive-v6", "derive-v7")
    assert v6.derivations["audio.offline.compressor:pcmSha256"] == "sha256-v1"
    assert v6.derivations["render.canvas2d:variantHashes"] == "sha256-v1"
    assert (v6.rules, v6.verdicts) == ("rules-v2", "verdicts-v2")
    # derive-v6 builds on derive-v5 and keeps its CSS normalizer.
    assert v6.normalizers == SUITES["derive-v5"].normalizers
    assert v6.normalizers["css.nojs-probes"] == "norm-css.nojs-probes-v3"
    for name in ("derive-v1", "derive-v2", "derive-v3", "derive-v4", "derive-v5"):
        assert "sha256-v1" not in SUITES[name].derivations.values()
    assert reads_blobs("sha256-v1", "render.canvas2d")
    assert not reads_blobs("canvas-noise-v1", "render.canvas2d")


def test_pcm_hash_is_computed_from_the_blob() -> None:
    raw = audio_raw()
    record = record_of("audio.offline.compressor", raw, [raw["pcmSha256"]])
    assert compute_derivation("sha256-v1", record, blobs={sha(PCM): PCM}) == sha(PCM)
    # A blob stored under the claimed name with other bytes is not the claimed one.
    assert compute_derivation("sha256-v1", record, blobs={sha(PCM): b"other"}) is None


def test_a_missing_blob_or_an_unlisted_ref_gives_null() -> None:
    raw = audio_raw()
    listed = record_of("audio.offline.compressor", raw, [raw["pcmSha256"]])
    assert compute_derivation("sha256-v1", listed, blobs={}) is None
    unlisted = record_of("audio.offline.compressor", raw, [])
    assert compute_derivation("sha256-v1", unlisted, blobs={sha(PCM): PCM}) is None
    not_a_hash = record_of("audio.offline.compressor", {**raw, "pcmSha256": "pcm"}, ["pcm"])
    assert compute_derivation("sha256-v1", not_a_hash, blobs={}) is None
    assert compute_derivation("sha256-v1", record_of("audio.offline.compressor", [], [])) is None


def test_variant_hashes_follow_the_variants() -> None:
    raw = canvas_raw()
    refs = with_refs({"id": "render.canvas2d", "raw": raw})["blobRefs"]
    blobs = {sha(data): data for data in canvas_blobs().values()}
    del blobs[sha(b"synthetic-png:clientjs")]
    value = compute_derivation("sha256-v1", record_of("render.canvas2d", raw, refs), blobs=blobs)
    assert [entry["name"] for entry in value] == [v["name"] for v in raw["variants"]]
    assert value[0] == {"name": "fpjs-text", "png": sha(b"synthetic-png:fpjs-text"), "rgba": None}
    assert value[2] == {
        "name": "thumbmark", "run": 0, "png": None, "rgba": sha(b"synthetic-rgba:thumbmark"),
    }  # fmt: skip
    assert value[5] == {"name": "clientjs", "png": None, "rgba": None}
    no_variants = record_of("render.canvas2d", {"variants": None}, [])
    assert compute_derivation("sha256-v1", no_variants, blobs=blobs) is None


def test_recompute_reads_the_bundle_blobs(tmp_path: Path) -> None:
    root = write_bundle(
        tmp_path / "bundle",
        session(),
        blobs={**canvas_blobs(), "pcm.bin": PCM},
        session_id="s_sha256",
    )
    derived = recompute(root, suite="derive-v6").fingerprints["derived"]
    assert derived["audio.offline.compressor"]["pcmSha256"] == {
        "algo": "sha256-v1",
        "value": sha(PCM),
    }
    hashes = derived["render.canvas2d"]["variantHashes"]["value"]
    assert all(entry["png"] or entry["rgba"] for entry in hashes)
    # An in-memory Evidence without blob bytes: the hashes are null.
    in_memory = recompute(evidence(session()), suite="derive-v6").fingerprints["derived"]
    assert in_memory["audio.offline.compressor"]["pcmSha256"]["value"] is None
    with_bytes = recompute(evidence(session()), suite="derive-v6", blobs={sha(PCM): PCM})
    assert with_bytes.fingerprints["derived"]["audio.offline.compressor"]["pcmSha256"][
        "value"
    ] == sha(PCM)
    # derive-v4 has no sha256-v1, so the same bundle gets no hashes there.
    v4 = recompute(root, suite="derive-v4").fingerprints["derived"]
    assert "audio.offline.compressor" not in v4


def test_a_damaged_blob_makes_only_its_own_hash_null(tmp_path: Path) -> None:
    root = write_bundle(
        tmp_path / "bundle",
        session(),
        blobs={**canvas_blobs(), "pcm.bin": PCM},
        session_id="s_damaged",
    )
    (root / "client" / "blobs" / f"{sha(PCM)}.bin").write_bytes(b"damaged")
    derived = recompute(root, suite="derive-v6").fingerprints["derived"]
    assert derived["audio.offline.compressor"]["pcmSha256"]["value"] is None
    hashes = derived["render.canvas2d"]["variantHashes"]["value"]
    assert all(entry["png"] or entry["rgba"] for entry in hashes)
