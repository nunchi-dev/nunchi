import pytest
from synthetic import (
    audio_raw,
    canvas_raw,
    chrome_windows_session,
    evidence,
    navigator_raw,
    screen_raw,
    server_records,
    signal,
    uach_raw,
    webgl_raw,
)

from nunchi_analysis.canonical import canonical_json
from nunchi_analysis.contract import SignalResult
from nunchi_analysis.layers import signal_hash
from nunchi_analysis.normalize import (
    GENERIC_NORMALIZER,
    get_normalizer,
    is_grease,
    normalize_raw,
    normalize_result,
    normalizer_algos,
    round_decimal,
    snap_refresh_rate,
    split_version,
)
from nunchi_analysis.recompute import recompute


def l1(signal_id: str, raw: object, *, v: int = 1) -> str:
    norm = normalize_raw(signal_id, raw, v=v)
    return signal_hash("signal-hash-v1", signal_id, norm.v, norm.algo, norm.hashed)


def test_navigator_treats_plugins_as_a_set_and_online_as_volatile() -> None:
    raw = navigator_raw()
    names = [plugin["name"] for plugin in raw["plugins"]]
    norm = normalize_raw("env.navigator", raw, v=2)
    assert norm.algo == "norm-env.navigator-v1"
    assert [plugin["name"] for plugin in norm.get("plugins")] == sorted(names)
    assert norm.get("pluginsOrder") == names
    assert norm.get("ua")["browser"] == "chrome"
    assert {"onLine", "pluginsOrder", "mimeTypesOrder", "ua"} <= norm.aux
    assert "onLine" not in norm.hashed and "plugins" in norm.hashed
    reordered = navigator_raw(plugins=list(reversed(raw["plugins"])), onLine=False)
    assert l1("env.navigator", reordered, v=2) == l1("env.navigator", raw, v=2)
    fewer = navigator_raw(plugins=raw["plugins"][:1])
    assert l1("env.navigator", fewer, v=2) != l1("env.navigator", raw, v=2)
    with_null = navigator_raw(plugins=[None, *raw["plugins"]])
    assert normalize_raw("env.navigator", with_null, v=2).get("pluginsOrder")[0] is None


def test_navigator_keeps_plugin_names_of_version_1_as_a_set() -> None:
    names = ["PDF Viewer", "Chrome PDF Viewer"]
    norm = normalize_raw("env.navigator", navigator_raw(plugins=names))
    assert norm.get("plugins") == sorted(names)
    assert norm.get("pluginsOrder") == names


def test_navigator_keeps_unexpected_shapes() -> None:
    norm = normalize_raw("env.navigator", {"plugins": [1, "x"], "extra": 1}, v=2)
    assert norm.get("plugins") == [1, "x"]
    assert "pluginsOrder" not in norm.fields
    assert norm.get("extra") == 1


def test_screen_hashes_ignore_window_geometry_but_not_screen_size() -> None:
    base = l1("env.screen", screen_raw())
    resized = screen_raw(innerWidth=1000, outerWidth=1100, screenX=40, orientationAngle=90)
    assert l1("env.screen", resized) == base
    assert l1("env.screen", screen_raw(width=2560)) != base
    assert l1("env.screen", screen_raw(refreshRateHz=60.03)) == base
    norm = normalize_raw("env.screen", screen_raw())
    assert norm.get("refreshRateHz") == 60
    assert norm.get("refreshRateHzExact") == 59.96


@pytest.mark.parametrize(
    ("estimate", "snapped"), [(59.96, 60), (143.7, 144), (119.2, 120), (61.9, 60), (66.0, 66)]
)
def test_refresh_rates_snap_to_common_panels(estimate: float, snapped: int) -> None:
    assert snap_refresh_rate(estimate) == snapped


def test_audio_hashes_rounded_sum_and_keeps_the_exact_double() -> None:
    norm = normalize_raw("audio.offline.compressor", audio_raw(), v=2)
    assert norm.get("sumAbs") == "124.0434753"
    assert norm.get("sumAbsExact") == 124.04347527516074
    assert {"sumAbsExact", "pcmSha256"} <= norm.aux  # the sample hash would undo the rounding
    resampled = audio_raw(pcmSha256="0" * 64)
    assert l1("audio.offline.compressor", resampled) == l1("audio.offline.compressor", audio_raw())
    nudged = audio_raw(sumAbs=124.04347527516074 + 1e-9)
    assert l1("audio.offline.compressor", nudged) == l1("audio.offline.compressor", audio_raw())
    other = audio_raw(sumAbs=124.04347657808103)
    assert l1("audio.offline.compressor", other) != l1("audio.offline.compressor", audio_raw())


def test_round_decimal_is_exact_and_drops_negative_zero() -> None:
    assert round_decimal(0.00390625, 7) == "0.0039062"  # exact binary tie rounds to even
    assert round_decimal(-0.00000001, 7) == "0.0000000"
    assert round_decimal(2.5, 0) == "2"


def test_set_like_lists_are_order_independent() -> None:
    uach = uach_raw()
    flipped_brands = uach_raw(brands=list(reversed(uach["brands"])))
    assert l1("env.uach", flipped_brands, v=2) == l1("env.uach", uach, v=2)
    extra = dict(uach["highEntropyExtra"])
    extra["fullVersionList"] = list(reversed(extra["fullVersionList"]))
    assert l1("env.uach", uach_raw(highEntropyExtra=extra), v=2) == l1("env.uach", uach, v=2)
    uach_norm = normalize_raw("env.uach", uach_raw(highEntropyExtra=extra), v=2)
    assert uach_norm.get("highEntropyExtraFullVersionListOrder")[0].startswith("Not A(Brand/")
    assert uach_norm.get("highEntropy")["architecture"] == "x86"
    webgl = webgl_raw()
    shuffled = webgl_raw(extensions=list(reversed(webgl["extensions"])))
    assert l1("render.webgl-params", shuffled) == l1("render.webgl-params", webgl)
    norm = normalize_raw("render.webgl-params", shuffled)
    assert norm.get("extensionsOrder") == list(reversed(webgl["extensions"]))
    webgl2 = dict(webgl["webgl2"], extensions=list(reversed(webgl["webgl2"]["extensions"])))
    assert l1("render.webgl-params", webgl_raw(webgl2=webgl2)) == l1("render.webgl-params", webgl)
    canvas = canvas_raw()
    swapped = canvas_raw(variants=list(reversed(canvas["variants"])), knownAnswerDeviation=3)
    assert l1("render.canvas2d", swapped, v=2) == l1("render.canvas2d", canvas, v=2)
    keyed = normalize_raw("render.canvas2d", canvas, v=2).get("variants")
    assert {"thumbmark#0", "thumbmark#1", "thumbmark#2", "fpjs-text"} <= set(keyed)
    voices = {
        "voices": [
            {"name": "A", "lang": "en-US", "voiceURI": "a", "localService": True, "default": True},
            {"name": "B", "lang": "ko-KR", "voiceURI": "b", "localService": True, "default": False},
        ]
    }
    flipped = {"voices": list(reversed(voices["voices"]))}
    assert l1("audio.speech-voices", flipped) == l1("audio.speech-voices", voices)
    waited = {**voices, "waitedMs": 800, "voicesChangedFired": True}
    assert l1("audio.speech-voices", waited) == l1("audio.speech-voices", voices)


def test_clienthello_ignores_grease_choice_and_extension_order() -> None:
    record = next(r for r in server_records() if r["id"] == "net.tls.clienthello")
    raw = record["raw"]
    norm = normalize_raw("net.tls.clienthello", raw, ctx="server")
    assert norm.get("cipherSuites")[0] == 0x0A0A
    other_grease = dict(raw, cipherSuites=[0xDADA, *raw["cipherSuites"][1:]])
    shuffled = dict(raw, extensions=[raw["extensions"][-1], *raw["extensions"][:-1]])
    assert l1("net.tls.clienthello", other_grease) == l1("net.tls.clienthello", raw)
    assert l1("net.tls.clienthello", shuffled) == l1("net.tls.clienthello", raw)
    no_pq = dict(raw, supportedGroups=[29, 23, 24])
    assert l1("net.tls.clienthello", no_pq) != l1("net.tls.clienthello", raw)


@pytest.mark.parametrize(
    ("code", "grease"), [(0x0A0A, True), (0xFAFA, True), (0x1A2A, False), (0x0A0B, False)]
)
def test_grease_detection(code: int, grease: bool) -> None:
    assert is_grease(code) is grease


def test_unknown_raw_versions_fall_back_to_the_generic_normalizer() -> None:
    norm = normalize_raw("env.screen", screen_raw(), v=3)
    assert norm.algo == GENERIC_NORMALIZER
    assert norm.aux == frozenset()


def test_non_object_raw_values_are_wrapped() -> None:
    norm = normalize_raw("env.screen", [1, 2])
    assert norm.fields == {"value": [1, 2]}


def test_failed_records_are_not_normalized() -> None:
    failed = SignalResult.from_dict(signal("render.webgpu", ok=False, err=("Error", "x")))
    assert normalize_result(failed) is None


def test_unknown_signals_and_algorithms_are_rejected() -> None:
    with pytest.raises(ValueError):
        normalize_raw("made.up", {})
    with pytest.raises(KeyError):
        get_normalizer("norm-env.screen-v99")
    with pytest.raises(ValueError):
        normalize_raw("env.intl", {}, algo="norm-env.screen-v1")


def test_registered_normalizers_are_versioned_ids() -> None:
    algos = normalizer_algos()
    assert GENERIC_NORMALIZER in algos
    assert all(algo.startswith("norm-") and "-v" in algo for algo in algos)


def test_split_version() -> None:
    assert split_version("143.0.7499.40") == (143, "143.0.7499.40")
    assert split_version("x.1") == (None, "x.1")
    assert split_version(None) == (None, None)


NAN = {"$js": "number", "v": "NaN"}
NEGATIVE_ZERO = {"$js": "number", "v": "-0"}


def test_tagged_javascript_values_are_hashed_as_received() -> None:
    assert canonical_json(NAN) == '{"$js":"number","v":"NaN"}'
    hashes = {
        l1("audio.offline.compressor", audio_raw(sumAbs=value))
        for value in (NAN, None, 0, NEGATIVE_ZERO)
    }
    assert len(hashes) == 4  # NaN, null, 0 and -0 stay distinct
    assert l1("audio.offline.compressor", audio_raw(sumAbs=dict(NAN))) == l1(
        "audio.offline.compressor", audio_raw(sumAbs=NAN)
    )


def test_normalizers_pass_tagged_values_through_unchanged() -> None:
    audio = normalize_raw("audio.offline.compressor", audio_raw(sumAbs=NAN))
    assert audio.get("sumAbs") == NAN and "sumAbsExact" not in audio.fields
    infinity = {"$js": "number", "v": "Infinity"}
    screen = normalize_raw("env.screen", screen_raw(refreshRateHz=infinity))
    assert screen.get("refreshRateHz") == infinity
    buffer = {"$js": "Float32Array", "v": [0.5, "NaN"]}
    webgl = normalize_raw("render.webgl-params", webgl_raw(extensions=[buffer, "EXT_a"]))
    assert webgl.get("extensions") == [buffer, "EXT_a"]  # not a string set: as is


def test_tagged_values_count_as_absent_for_layers() -> None:
    records = chrome_windows_session(env_hardware={"hardwareConcurrency": NAN})
    device = recompute(evidence(records)).fingerprints["layers"]["deviceFP"]
    assert device["components"]["cores"] is None
    assert "cores" in device["missing"]
