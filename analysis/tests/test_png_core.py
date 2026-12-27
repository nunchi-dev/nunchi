"""PNG cores (R1 3, R7 2): Firefox's per-session ``deBG`` chunk stops changing the canvas hashes
under ``derive-v7``, and the suites before it are unchanged."""

from __future__ import annotations

from typing import Any

from synthetic import canvas_raw

from nunchi_analysis.layers import signal_hash
from nunchi_analysis.normalize import normalize_raw
from nunchi_analysis.versioning import SUITES, get_suite

CORE = "c" * 64


def _hash(signal_id: str, raw: object, *, v: int, algo: str | None = None) -> str:
    norm = normalize_raw(signal_id, raw, v=v, algo=algo)
    return signal_hash("signal-hash-v1", signal_id, norm.v, norm.algo, norm.hashed)


def _firefox_session(session: str) -> dict[str, Any]:
    """A version 3 record of one Firefox session: each PNG carries the session's deBG chunk, so its
    SHA-256 differs per session, while the cores are the same."""
    raw = canvas_raw()
    variants = []
    cores = []
    for variant in raw["variants"]:
        if "pngSha256" in variant:
            variants.append({**variant, "pngSha256": f"{session}{variant['name']}".ljust(64, "0")})
            cores.append({"name": variant["name"], "sha256": CORE, "extraChunks": ["deBG"]})
        else:
            variants.append(variant)
    return {**raw, "variants": variants, "pngCore": cores}


def test_derive_v7_pins_the_core_normalizers_and_keeps_derive_v6() -> None:
    v7, v6 = get_suite("derive-v7"), SUITES["derive-v6"]
    assert v7.normalizers["render.canvas2d"] == "norm-render.canvas2d-v2"
    assert v7.normalizers["render.webgl-image"] == "norm-render.webgl-image-v1"
    assert v6.normalizers["render.canvas2d"] == "norm-render.canvas2d-v1"
    assert "render.webgl-image" not in v6.normalizers
    assert {k: v for k, v in v7.normalizers.items() if not k.startswith("render.")} == {
        k: v for k, v in v6.normalizers.items() if not k.startswith("render.")
    }
    assert (v7.derivations, v7.rules, v7.verdicts) == (v6.derivations, v6.rules, v6.verdicts)


def test_two_firefox_sessions_hash_alike_by_their_cores() -> None:
    a, b = _firefox_session("a"), _firefox_session("b")
    assert _hash("render.canvas2d", a, v=3) == _hash("render.canvas2d", b, v=3)
    # derive-v6's normalizer does not read version 3: the generic one hashes every pngSha256.
    old = SUITES["derive-v6"].normalizers["render.canvas2d"]
    assert _hash("render.canvas2d", a, v=3, algo=old) != _hash("render.canvas2d", b, v=3, algo=old)
    norm = normalize_raw("render.canvas2d", a, v=3)
    text = norm.get("variants")["fpjs-text"]
    assert "pngSha256" not in text
    assert text["pngCoreSha256"] == CORE
    assert text["pngExtraChunks"] == ["deBG"]
    # The replaced SHA-256s stay aside, by variant; pngCore itself is aux.
    assert norm.get("pngSha256")["fpjs-text"] == a["variants"][0]["pngSha256"]
    assert {"pngSha256", "pngCore"} <= norm.aux
    assert "pngCore" not in norm.hashed


def test_the_chunk_names_are_hashed_and_a_variant_without_a_core_keeps_its_png() -> None:
    a = _firefox_session("a")
    plain = {**a, "pngCore": [{**c, "extraChunks": []} for c in a["pngCore"]]}
    # A browser that adds no chunk is another value: the randomization itself is a signal.
    assert _hash("render.canvas2d", a, v=3) != _hash("render.canvas2d", plain, v=3)
    unread = {**a, "pngCore": [{**c, "sha256": None, "extraChunks": None} for c in a["pngCore"]]}
    norm = normalize_raw("render.canvas2d", unread, v=3)
    assert norm.get("variants")["fpjs-text"]["pngSha256"] == a["variants"][0]["pngSha256"]


def test_earlier_canvas_versions_normalize_as_in_v1() -> None:
    raw = canvas_raw()
    v1 = normalize_raw("render.canvas2d", raw, v=2, algo="norm-render.canvas2d-v1")
    v2 = normalize_raw("render.canvas2d", raw, v=2, algo="norm-render.canvas2d-v2")
    assert v2.hashed == v1.hashed
    assert v2.fields == v1.fields


def test_the_webgl_scene_hashes_its_core() -> None:
    def record(png: str) -> dict[str, Any]:
        return {
            "contextType": "webgl",
            "variants": [
                {"name": "blend-triangles", "width": 128, "height": 64, "pngSha256": png,
                 "rgbaSha256": "d" * 64, "rowOrder": "bottom-up", "antialias": True,
                 "error": None},
                {"name": "thumbmark", "run": 0, "width": 200, "height": 100,
                 "rgbaSha256": "e" * 64, "rowOrder": "bottom-up", "error": None},
            ],
            "pngCore": [{"name": "blend-triangles", "sha256": CORE, "extraChunks": ["deBG"]}],
        }  # fmt: skip

    a, b = record("a" * 64), record("b" * 64)
    assert _hash("render.webgl-image", a, v=2) == _hash("render.webgl-image", b, v=2)
    norm = normalize_raw("render.webgl-image", a, v=2)
    assert norm.get("variants")[0]["pngCoreSha256"] == CORE
    assert norm.get("pngSha256") == {"blend-triangles": "a" * 64}
    # Version 1, without cores, is hashed as it is.
    v1 = {k: v for k, v in a.items() if k != "pngCore"}
    assert (
        normalize_raw("render.webgl-image", v1, v=1).hashed
        == normalize_raw("render.webgl-image", v1, v=1, algo="norm-generic-v1").hashed
    )
