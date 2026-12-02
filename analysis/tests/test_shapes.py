"""Readers for W2 raw shapes: WebGL identity and installed fonts."""

from synthetic import NVIDIA_ANGLE, fonts_raw, gl_context, webgl_raw

from nunchi_analysis.normalize import detected_fonts, normalize_raw, webgl_identity


def test_webgl_identity_prefers_unmasked_strings() -> None:
    identity = webgl_identity(webgl_raw())
    assert identity.renderer == NVIDIA_ANGLE
    assert identity.vendor == "Google Inc. (NVIDIA)"
    assert identity.renderer_path == ("webgl", "unmaskedRenderer")


def test_webgl_identity_uses_parameters_in_gecko() -> None:
    gecko = webgl_raw(
        unmaskedVendor=None,
        unmaskedRenderer=None,
        debugRendererInfoQueried=False,
        parameters={"VENDOR": "NVIDIA Corporation", "RENDERER": "NVIDIA GeForce GTX 980"},
    )
    identity = webgl_identity(gecko)
    assert (identity.vendor, identity.renderer) == ("NVIDIA Corporation", "NVIDIA GeForce GTX 980")
    assert identity.renderer_path == ("webgl", "parameters", "RENDERER")


def test_webgl_identity_falls_back_to_webgl2_and_to_nothing() -> None:
    only_webgl2 = {"webgl": None, "webgl2": gl_context(), "majorPerformanceCaveat": None}
    assert webgl_identity(only_webgl2).renderer_path == ("webgl2", "unmaskedRenderer")
    for raw in (None, {}, {"webgl": "broken"}, [1]):
        assert webgl_identity(raw).renderer is None


def test_installed_fonts_follow_the_fingerprintjs_method() -> None:
    raw = fonts_raw(["Segoe UI", "Malgun Gothic"], ["Arial Black", "Segoe UI", "Malgun Gothic"])
    assert detected_fonts(raw) == ["Segoe UI", "Malgun Gothic"]
    one_dimension = dict(raw, sizes=[[384, 55, 365, 56, 384, 55], *raw["sizes"][1:]])
    assert detected_fonts(one_dimension) == ["Arial Black", "Segoe UI", "Malgun Gothic"]
    assert detected_fonts({"families": ["x"], "sizes": [], "base": []}) is None
    assert detected_fonts(None) is None


def test_font_normalizer_adds_installed_families_outside_the_hash() -> None:
    norm = normalize_raw("render.fonts", fonts_raw(["Segoe UI"], ["Arial Black", "Segoe UI"]))
    assert norm.get("detected") == ["Segoe UI"]
    assert "detected" in norm.aux and "sizes" in norm.hashed
