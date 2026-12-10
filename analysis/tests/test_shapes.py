"""Readers for the W9 contract §2 raw shapes: WebGL identity and installed fonts."""

import copy

from synthetic import NVIDIA_ANGLE, firefox_webgl_raw, fonts_raw, webgl_raw

from nunchi_analysis.normalize import (
    BASE_FONTS,
    detected_fonts,
    font_probe,
    normalize_raw,
    webgl_identity,
)


def test_webgl_identity_prefers_unmasked_strings() -> None:
    identity = webgl_identity(webgl_raw())
    assert identity.renderer == NVIDIA_ANGLE
    assert identity.vendor == "Google Inc. (NVIDIA)"
    assert identity.renderer_path == ("unmaskedRenderer",)


def test_webgl_identity_reads_the_values_gecko_unmasks() -> None:
    identity = webgl_identity(firefox_webgl_raw("NVIDIA GeForce GTX 980"))
    assert (identity.vendor, identity.renderer) == ("NVIDIA Corporation", "NVIDIA GeForce GTX 980")
    assert identity.renderer_path == ("renderer",)


def test_webgl_identity_ignores_tagged_values_and_other_shapes() -> None:
    undefined = {"$js": "undefined"}
    tagged = webgl_raw(unmaskedRenderer=undefined, renderer=undefined)
    assert webgl_identity(tagged).renderer is None
    for raw in (None, {}, {"contextType": None}, [1]):
        assert webgl_identity(raw).renderer is None


def test_installed_fonts_follow_the_offset_method() -> None:
    raw = fonts_raw(["Segoe UI", "Malgun Gothic"], ["Arial Black", "Segoe UI", "Malgun Gothic"])
    probe = font_probe(raw)
    assert probe is not None
    assert probe.probed == ("Arial Black", "Malgun Gothic", "Segoe UI")
    assert probe.detected == ("Malgun Gothic", "Segoe UI")
    assert detected_fonts(raw) == ["Malgun Gothic", "Segoe UI"]
    taller = copy.deepcopy(raw)
    taller["probeSets"]["nunchi"]["fonts"]["Arial Black"][BASE_FONTS.index("serif")][1] += 1
    assert detected_fonts(taller) == ["Arial Black", "Malgun Gothic", "Segoe UI"]


def test_thumbmark_widths_count_when_they_match_no_base_width() -> None:
    raw = fonts_raw(["Segoe UI"], ["Segoe UI"])
    raw["probeSets"]["thumbmark-90"] = {
        "method": "thumbmark-canvas-measure",
        "baseline": {"monospace": 600, "sans-serif": 560, "serif": 590},
        "fonts": {"Menlo": 600, "Gill Sans": 575.5},
        "skipped": [],
    }
    raw["probeSets"]["single"] = {"baseline": 560, "fonts": {"Calibri": 561, "Arial": 560}}
    probe = font_probe(raw)
    assert probe is not None
    assert probe.detected == ("Calibri", "Gill Sans", "Segoe UI")
    assert probe.probed == ("Arial", "Calibri", "Gill Sans", "Menlo", "Segoe UI")


def test_unusable_font_shapes_are_left_out() -> None:
    assert font_probe(None) is None
    assert font_probe({"probeSets": {}}) is None
    assert font_probe({"probeSets": {"thumbmark-90": None}}) is None
    assert font_probe({"families": ["x"], "sizes": [], "base": []}) is None
    raw = fonts_raw(["Segoe UI"], ["Segoe UI"])
    raw["probeSets"]["nunchi"]["fonts"]["Broken"] = [[1, 2]]
    raw["probeSets"]["nunchi"]["fonts"]["Tagged"] = [[{"$js": "number", "v": "NaN"}, 1]] * 3
    probe = font_probe(raw)
    assert probe is not None and probe.probed == ("Segoe UI",)


def test_font_normalizer_adds_installed_families_outside_the_hash() -> None:
    raw = fonts_raw(["Segoe UI"], ["Arial Black", "Segoe UI"])
    norm = normalize_raw("render.fonts", raw, v=2)
    assert norm.algo == "norm-render.fonts-v1"
    assert norm.get("detected") == ["Segoe UI"]
    assert "detected" in norm.aux and "probeSets" in norm.hashed
