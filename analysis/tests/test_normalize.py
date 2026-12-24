import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from synthetic import (
    CSS_PROBE_ORIGINAL,
    CSS_PROBE_VECTORS,
    audio_raw,
    canvas_raw,
    chrome_windows_session,
    consistent_session,
    evidence,
    navigator_raw,
    per_visit_raws,
    screen_raw,
    server_records,
    signal,
    uach_raw,
    webgl_raw,
    write_bundle,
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
    parse_user_agent,
    round_decimal,
    snap_refresh_rate,
    split_version,
)
from nunchi_analysis.normalize._registry import register
from nunchi_analysis.recompute import recompute
from nunchi_analysis.versioning import get_suite
from nunchi_analysis.worker import result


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


def test_version_2_writes_no_text_of_its_own_for_another_type() -> None:
    """Review analysis-rules-verdicts-r16-1: version 1, frozen in derive-v1, writes a list or an
    object as Python does."""

    def both(signal_id: str, raw: dict, v: int) -> list:
        ids = (f"norm-{signal_id}-v{version}" for version in (1, 2))
        return [normalize_raw(signal_id, raw, v=v, algo=algo) for algo in ids]

    one, two = both("env.uach", uach_raw(), 2)
    assert (one.fields, one.aux) == (two.fields, two.aux)
    odd = [{"brand": ["a"], "version": "1"}]
    one, two = both("env.uach", uach_raw(brands=odd), 2)
    assert (one.get("brands"), two.get("brands")) == (["['a']/1"], odd)
    assert one.get("highEntropy") == two.get("highEntropy")

    named = (("B", "b"), ("A", "b"), ("A", "a"), (None, "c"), (["a"], "b"))
    voices = [{"name": name, "lang": "en", "voiceURI": uri} for name, uri in named]
    one, two = both("audio.speech-voices", {"voices": voices[:4]}, 1)
    assert (one.fields, one.aux) == (two.fields, two.aux)
    _, two = both("audio.speech-voices", {"voices": voices}, 1)
    assert [voice["name"] for voice in two.get("voices")] == ["A", ["a"], "A", "B", None]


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


@pytest.mark.parametrize("version", ["9" * 4301, "9" * 7, "²", "١٤٣", "", ".1", "143x"])
def test_version_majors_beyond_six_ascii_digits_are_unknown(version: str) -> None:
    """Review analysis-metrics-matching-1: int() refuses digit runs beyond 4300 characters."""
    assert split_version(version)[0] is None


@pytest.mark.parametrize("digits", [4301, 7])
def test_user_agent_majors_beyond_six_digits_are_unknown(digits: int) -> None:
    ua = parse_user_agent(f"Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/{'9' * digits}.0")
    assert ua.browser == "chrome"
    assert ua.browser_major is None
    assert ua.as_dict()["browserMajor"] is None


def test_version_majors_parse() -> None:
    assert split_version("143.0.7499.40") == (143, "143.0.7499.40")
    assert split_version("999999") == (999999, "999999")


def _server(visit: int = 1, **overrides: Any) -> dict[str, Any]:
    return {record["id"]: record["raw"] for record in server_records(visit=visit, **overrides)}


def test_clienthello_ignores_grease_choice_and_extension_order() -> None:
    raw = _server()["net.tls.clienthello"]
    norm = normalize_raw("net.tls.clienthello", raw, ctx="server")
    assert norm.get("cipherSuites")[0] == 0x0A0A
    assert norm.get("keyShares")[0] == {"group": 0x0A0A, "length": 1}
    other_grease = dict(raw, cipherSuites=[0xDADA, *raw["cipherSuites"][1:]])
    shuffled = dict(raw, extensions=[raw["extensions"][-1], *raw["extensions"][:-1]])
    assert l1("net.tls.clienthello", other_grease) == l1("net.tls.clienthello", raw)
    assert l1("net.tls.clienthello", shuffled) == l1("net.tls.clienthello", raw)
    no_pq = dict(raw, supportedGroups=[29, 23, 24])
    assert l1("net.tls.clienthello", no_pq) != l1("net.tls.clienthello", raw)


SERVER_SIGNALS = sorted(_server())


@pytest.mark.parametrize("signal_id", SERVER_SIGNALS)
def test_server_records_hash_alike_across_connections_and_visits(signal_id: str) -> None:
    """Review analysis-core-5: connection ids, the per-connection copies, GREASE values, the
    extension shuffle, resumption state, sequence numbers, the route (TTL, MSS clamping), the
    SETTINGS acknowledgement, request headers and the address do not reach the L1 hash."""
    first, later = _server()[signal_id], _server(visit=2)[signal_id]
    assert first != later
    assert l1(signal_id, later) == l1(signal_id, first)
    for raw in (first, later):  # every member stays available, hashed only when allowlisted
        norm = normalize_raw(signal_id, raw, ctx="server")
        assert set(raw) <= set(norm.fields)
        assert {"connId", "connections"}.isdisjoint(norm.hashed)


@pytest.mark.parametrize(
    ("signal_id", "change"),
    [
        ("net.tls.clienthello", {"cipherSuites": [0x3A3A, 4865, 4867, 4866]}),
        ("net.tls.clienthello", {"extensions": [0x5A5A, 0, 23, 65281, 10, 11, 35, 16, 0x1A1A]}),
        ("net.tls.clienthello", {"ech": None}),
        ("net.tcp.syn", {"ttl": 52}),  # initial TTL 64: another stack
        ("net.tcp.syn", {"window": 65535, "optionKinds": [2, 1, 3, 1, 1, 8, 4, 0, 0]}),
        ("net.tcp.syn", {"payloadLength": 517}),  # TCP Fast Open
        ("net.tls.resumption", {"cipherSuite": 4866}),
        (
            "net.http2.frames",
            {"settings": [{"ack": False, "settings": [{"id": 1, "value": 65536}]}]},
        ),
        ("net.http2.frames", {"windowUpdates": [{"streamId": 0, "increment": 12517377}]}),
        ("net.http.headers", {"headers": [[":method", "GET"], ["user-agent", "curl/8.5.0"]]}),
        ("net.ip.intel", {"asn": 64501}),
        ("net.ip.intel", {"hosting": True}),
    ],
)
def test_server_records_still_tell_stacks_apart(signal_id: str, change: dict[str, Any]) -> None:
    raw = _server()[signal_id]
    assert l1(signal_id, {**raw, **change}) != l1(signal_id, raw)


def test_css_probes_hash_the_bits_that_hit() -> None:
    raw = _server()["css.nojs-probes"]
    norm = normalize_raw("css.nojs-probes", raw, ctx="server")
    assert norm.get("bits") == [2, 7]
    assert norm.hashed == {"catalog": "nunchi-css", "version": 1, "bits": [2, 7]}
    fewer = {**raw, "loads": [load for load in raw["loads"] if load.get("bit") != 7]}
    assert l1("css.nojs-probes", fewer) != l1("css.nojs-probes", raw)


def _cut_off_load(catalog: str = "nunchi-css", version: int = 1) -> dict[str, Any]:
    return {"type": "cutoff", "catalog": catalog, "version": version, "path": "/api/cp/n/1/cutoff"}


def _css_v2(raw: object) -> tuple[Any, str]:
    norm = normalize_raw("css.nojs-probes", raw, ctx="server", algo="norm-css.nojs-probes-v2")
    return norm, signal_hash("signal-hash-v1", "css.nojs-probes", 1, norm.algo, norm.hashed)


def test_css_probes_v2_hash_a_cut_off_set_without_the_bits_that_came() -> None:
    # Issue #83: how far the loads got before the page cut them off depends on the link.
    raw = _server()["css.nojs-probes"]
    cut = {**raw, "loads": [*raw["loads"], _cut_off_load()]}
    norm, digest = _css_v2(cut)
    assert norm.hashed == {"catalog": "nunchi-css", "version": 1, "cutOff": True}
    assert norm.get("bitsLoaded") == [2, 7]
    fewer = {**cut, "loads": [load for load in cut["loads"] if load.get("bit") != 7]}
    assert _css_v2(fewer)[1] == digest
    assert _css_v2(raw)[1] != digest


def test_css_probes_v2_hash_a_whole_set_as_v1() -> None:
    raw = _server()["css.nojs-probes"]
    v1 = normalize_raw("css.nojs-probes", raw, ctx="server", algo="norm-css.nojs-probes-v1")
    assert _css_v2(raw)[0].hashed == v1.hashed
    # A cut-off load of another catalog version says nothing of this one.
    other = {**raw, "loads": [*raw["loads"], _cut_off_load(version=2)]}
    assert _css_v2(other)[0].hashed == v1.hashed


def _css_hits(*bits: int, catalog: str = "nunchi-css", version: int = 1) -> dict[str, Any]:
    """A ``css.nojs-probes`` record whose loads hit ``bits`` in this order."""
    raw = _server()["css.nojs-probes"]
    stylesheet, hit = raw["loads"][0], raw["loads"][1]
    loads = [{**stylesheet, "catalog": catalog, "version": version}]
    loads += [
        {**hit, "catalog": catalog, "version": version, "path": f"/api/cp/n/1/h/{bit}", "bit": bit}
        for bit in bits
    ]
    return {**raw, "catalog": catalog, "version": version, "loads": loads}


def _css_v3(raw: object) -> tuple[Any, str]:
    norm = normalize_raw("css.nojs-probes", raw, ctx="server", algo="norm-css.nojs-probes-v3")
    return norm, signal_hash("signal-hash-v1", "css.nojs-probes", 1, norm.algo, norm.hashed)


SERIF_920 = 137  # measure.serif-ch.920-980 of catalog nunchi-css v1
SERIF_860 = 136  # measure.serif-ch.860-920
MONO_LT_850 = 150  # measure.monospace-ch.lt-850


def test_css_probes_v3_settle_a_measurement_on_the_interval_that_loaded_last() -> None:
    # Issue #50: Firefox lays serif-ch out once before its fonts are ready, then again.
    settled = _css_hits(0, 1, SERIF_860, MONO_LT_850, SERIF_920)
    norm, digest = _css_v3(settled)
    assert norm.hashed["bits"] == [0, 1, SERIF_920, MONO_LT_850]
    assert norm.get("bitsLoaded") == [0, 1, SERIF_860, SERIF_920, MONO_LT_850]
    assert norm.get("settled") == {"measure.serif-ch": SERIF_920}
    assert _css_v3(_css_hits(0, 1, SERIF_920, MONO_LT_850))[1] == digest
    # The order decides, by each bit's last load; another final interval hashes apart.
    assert _css_v3(_css_hits(0, 1, SERIF_920, SERIF_860))[1] != digest
    assert _css_v3(_css_hits(0, 1, SERIF_920, SERIF_860, SERIF_920, MONO_LT_850))[1] == digest


def test_css_probes_v3_hash_every_other_set_as_v2() -> None:
    for raw in (
        _css_hits(0, 1, SERIF_920, MONO_LT_850),  # stable
        _css_hits(1, SERIF_860, SERIF_920),  # the measurement's control did not load
        _css_hits(0, 2, SERIF_860, SERIF_920),  # a canary loaded: the client preloads
        _css_hits(0, SERIF_860, SERIF_920, version=2),  # no table for this catalog version
        {**_css_hits(0, SERIF_860, SERIF_920), "loads": "?"},
    ):
        v2 = normalize_raw("css.nojs-probes", raw, ctx="server", algo="norm-css.nojs-probes-v2")
        norm = _css_v3(raw)[0]
        assert norm.hashed == v2.hashed
        assert norm.get("settled") is None
    cut = _css_hits(0, SERIF_860, SERIF_920)
    cut["loads"].append(_cut_off_load())
    assert _css_v3(cut)[0].hashed == {"catalog": "nunchi-css", "version": 1, "cutOff": True}


def test_css_probes_v3_settle_as_w4s_decoder() -> None:
    """The pinned measurements are W4's generated catalog's, and they settle every decode vector
    of css-probe-bits-v2 on the interval W4's decoder settles it on."""
    from nunchi_analysis.normalize.signals import _CSS_CANARIES, _CSS_MEASUREMENTS

    catalog_path = CSS_PROBE_ORIGINAL.with_name("nunchi-css.v1.json")
    if not catalog_path.exists():
        pytest.skip(f"{catalog_path} is not in this checkout")
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    by_id = {b["id"]: b["bit"] for b in catalog["bits"]}
    measurements: dict[str, tuple[int, list[int]]] = {}
    for b in catalog["bits"]:
        if b["role"] == "probe" and b["kind"] == "container":
            _control, bits = measurements.setdefault(b["group"], (by_id[b["control"]], []))
            bits.append(b["bit"])
    pinned = _CSS_MEASUREMENTS[("nunchi-css", 1)]
    assert {group: (c, list(bits)) for group, (c, bits) in pinned.items()} == measurements
    assert _CSS_CANARIES[("nunchi-css", 1)] == {
        b["bit"] for b in catalog["bits"] if b["role"] == "canary"
    }
    vectors = json.loads(CSS_PROBE_VECTORS.read_text(encoding="utf-8"))["vectors"]
    checked = 0
    for vector in vectors:
        if vector["algo"] != "css-probe-bits-v2" or vector["result"].get("preload"):
            continue
        raw = _css_hits(*vector["hits"])
        if vector.get("cutOff"):
            raw["loads"].append(_cut_off_load())
        norm = _css_v3(raw)[0]
        expected = vector["result"].get("settled", {})
        if vector.get("cutOff"):
            assert norm.get("settled") is None
            continue
        assert {g: by_id[i] for g, i in expected.items()} == (norm.get("settled") or {})
        checked += 1
    assert checked >= 4


def test_css_probes_v1_still_read_a_cut_off_load_as_nothing() -> None:
    # derive-v1 and derive-v2 are frozen: the cut-off load is not a hit there.
    raw = _server()["css.nojs-probes"]
    cut = {**raw, "loads": [*raw["loads"], _cut_off_load()]}
    v1 = "norm-css.nojs-probes-v1"
    assert normalize_raw("css.nojs-probes", cut, ctx="server", algo=v1).hashed == (
        normalize_raw("css.nojs-probes", raw, ctx="server", algo=v1).hashed
    )


def test_per_visit_server_observations_hash_presence_only() -> None:
    records = _server()
    for signal_id in ("net.rtt", "net.dns.resolver", "storage.session-correlation"):
        assert normalize_raw(signal_id, records[signal_id], ctx="server").hashed == {}


def test_rtt_v2_from_macos_and_windows_hashes_presence_only() -> None:
    """Version 2 of net.rtt adds the macOS and Windows sources, which lack some members."""
    windows = {
        "source": "sio_tcp_info",
        "state": 4,
        "rttUs": 812,
        "minRttUs": 790,
        "sndMss": 1460,
        "unavailable": ["rttVarUs", "rcvRttUs", "options"],
    }
    norm = normalize_raw("net.rtt", {"tcpInfo": [windows], "handshakeUs": 4100}, v=2, ctx="server")
    assert norm.algo == "norm-net.rtt-v1"
    assert norm.hashed == {}


def test_ice_observations_hash_presence_only() -> None:
    """Review round 2, analysis-core-5: W3 writes W4's STUN observations as the media.ice server
    record (nonce, ports, transaction ids), and the window record lists ICE candidates."""
    stun = {
        "type": "message",
        "transport": "udp",
        "server": "198.51.100.30:3478",
        "client": "203.0.113.7:61001",
        "method": "binding",
        "transactionId": "a1" * 12,
        "username": "n_first:abc",
    }
    first = {"observations": [stun]}
    later = {
        "observations": [
            {
                **stun,
                "client": "203.0.113.84:50123",
                "transactionId": "b2" * 12,
                "username": "n_x:y",
            }
        ]
    }
    assert l1("media.ice", later) == l1("media.ice", first)
    candidates = {"candidates": [{"type": "srflx", "address": "203.0.113.7", "port": 61001}]}
    assert normalize_raw("media.ice", candidates).hashed == {}


def test_hashed_and_aux_declarations_exclude_each_other() -> None:
    with pytest.raises(ValueError, match="either aux or hashed"):
        register("net.rtt", 99, aux=("tcpInfo",), hashed=())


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


# ── derive-v3 (issue #84) ───────────────────────────────────────────────────────────────────────


def test_api_surface_lists_are_sets() -> None:
    """Firefox lists its global interfaces in another order at nearly every visit."""
    first = {
        "globalInterfaces": ["Window", "Lock", "Event"],
        "navigatorPrototype": ["userAgent", "language"],
        "elementPrototype": ["id", "after"],
        "htmlElementPrototype": ["title", "hidden"],
        "documentPrototype": ["body", "URL"],
        "cssProperties": ["color", "align-content"],
        "probes": {"in:window.safari": False, "css:display:grid": True},
    }
    second = {
        name: list(reversed(value)) if isinstance(value, list) else value
        for name, value in first.items()
    }
    assert l1("env.api-surface", first) == l1("env.api-surface", second)
    norm = normalize_raw("env.api-surface", first, algo="norm-env.api-surface-v1")
    assert norm.get("globalInterfaces") == ["Event", "Lock", "Window"]
    assert norm.get("globalInterfacesOrder") == first["globalInterfaces"]
    assert "globalInterfacesOrder" not in norm.hashed and "probes" in norm.hashed
    # Membership still counts: an interface that is missing is another browser.
    assert l1("env.api-surface", first) != l1(
        "env.api-surface", {**first, "globalInterfaces": ["Window", "Lock"]}
    )
    assert (
        normalize_raw("env.api-surface", {"globalInterfaces": None}).get("globalInterfaces") is None
    )


def test_webgpu_features_are_sets() -> None:
    """Chromium lists its adapter features in one of two orders."""
    adapter = {"request": "default", "features": ["timestamp-query", "bgra8unorm-storage"]}
    first = {
        "wgslLanguageFeatures": ["packed_4x8_integer_dot_product", "pointer_composite_access"],
        "adapters": [adapter, {"request": "low-power", "features": None, "info": None}],
        "computeBits": [1, 2],
    }
    second = {
        **first,
        "wgslLanguageFeatures": first["wgslLanguageFeatures"][::-1],
        "adapters": [{**adapter, "features": adapter["features"][::-1]}, first["adapters"][1]],
    }
    assert l1("render.webgpu", first) == l1("render.webgpu", second)
    norm = normalize_raw("render.webgpu", second)
    assert norm.get("adapters")[0]["features"] == ["bgra8unorm-storage", "timestamp-query"]
    assert norm.get("adapterFeaturesOrder") == [["bgra8unorm-storage", "timestamp-query"], None]
    assert set(norm.aux) == {"wgslLanguageFeaturesOrder", "adapterFeaturesOrder"}
    assert l1("render.webgpu", first) != l1("render.webgpu", {**first, "computeBits": [1, 3]})
    without = {"adapters": [{"features": None}]}
    assert normalize_raw("render.webgpu", without).fields == without


def test_timers_hash_the_resolution_not_the_visit() -> None:
    first = {
        "steps": [0.10000000149011612, 0.2],
        "minStepMs": 0.10000000149011612,
        "crossOriginIsolated": False,
        "sharedArrayBuffer": False,
        "timeOrigin": 1796973467790.1,
        "clockOffsetMs": -0.4,
        "frameIntervalsMs": [16.7, 16.6],
    }
    second = {
        **first,
        "steps": [0.09999999962747097],
        "minStepMs": 0.09999999962747097,
        "timeOrigin": 1796973999999.5,
        "clockOffsetMs": 0.3,
        "frameIntervalsMs": None,
    }
    assert l1("engine.timers", first) == l1("engine.timers", second)
    norm = normalize_raw("engine.timers", second)
    assert norm.hashed == {
        "minStepMs": "0.100",
        "crossOriginIsolated": False,
        "sharedArrayBuffer": False,
    }
    assert norm.get("minStepMsExact") == 0.09999999962747097
    assert l1("engine.timers", first) != l1("engine.timers", {**first, "minStepMs": 1})
    assert l1("engine.timers", first) != l1("engine.timers", {**first, "crossOriginIsolated": True})


CHROME_OFFER = (
    "v=0\r\no=- {session} 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0 1\r\n"
    "a=extmap-allow-mixed\r\na=msid-semantic: WMS\r\n"
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 63\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:{ufrag}\r\n"
    "a=ice-pwd:{pwd}\r\na=ice-options:trickle\r\na=fingerprint:sha-256 {fingerprint}\r\n"
    "a=setup:actpass\r\na=mid:0\r\na=rtpmap:111 opus/48000/2\r\n"
)
FIREFOX_OFFER = (
    "v=0\r\no=mozilla...THIS_IS_SDPARTA-99.0 {session} 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n"
    "a=fingerprint:sha-256 {fingerprint}\r\na=msid-semantic:WMS *\r\n"
    "m=audio 9 UDP/TLS/RTP/SAVPF 109\r\na=ice-pwd:{pwd}\r\na=ice-ufrag:{ufrag}\r\n"
    "a=msid:{{{ufrag}}} {{{pwd}}}\r\na=ssrc:{session} cname:{{{ufrag}}}\r\n"
    "a=ssrc-group:FID {session} 12\r\na=candidate:0 1 UDP 2122252543 {ufrag}.local 9 typ host\r\n"
)


def offer(template: str, number: int) -> str:
    return template.format(
        session=7668808786588471078 + number,
        ufrag=f"u{number}x",
        pwd=f"p{number}" * 8,
        fingerprint=":".join([f"{number:02X}"] * 32),
    )


@pytest.mark.parametrize("template", [CHROME_OFFER, FIREFOX_OFFER])
def test_sdp_offers_hash_without_the_ids_of_each_connection(template: str) -> None:
    def raw(number: int) -> dict[str, Any]:
        return {
            "offers": [{"name": "datachannel-av", "sdp": offer(template, number), "error": None}],
            "certificates": [
                {
                    "label": "ECDSA-P256",
                    "supported": True,
                    "error": None,
                    "fingerprintAlgorithms": ["sha-256"],
                }
            ],
        }

    assert l1("media.sdp", raw(1)) == l1("media.sdp", raw(2))
    norm = normalize_raw("media.sdp", raw(1))
    sdp = norm.get("offers")[0]["sdp"]
    for made_up in ("7668808786588471079", "u1x", "p1p1", "01:01"):
        assert made_up not in sdp
    assert sdp.endswith("\r\n") and sdp.count("\r\n") == offer(template, 1).count("\r\n")
    assert "a=fingerprint:sha-256 <fingerprint>" in sdp
    assert norm.get("offersExact") == raw(1)["offers"] and "offersExact" in norm.aux
    # What the browser decides still counts: its codecs, and their order.
    other = raw(1)
    other["offers"][0]["sdp"] = other["offers"][0]["sdp"].replace("UDP/TLS/RTP/SAVPF", "RTP/AVP")
    assert l1("media.sdp", raw(1)) != l1("media.sdp", other)


def test_sdp_lines_that_hold_no_ids_stay() -> None:
    from nunchi_analysis.normalize.signals import sdp_without_ids

    kept = "v=0\na=msid-semantic:WMS\na=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level\nx"
    assert sdp_without_ids(kept) == kept
    assert sdp_without_ids("a=msid-semantic: WMS s1 *\r\n") == "a=msid-semantic: WMS <stream> *\r\n"
    assert sdp_without_ids("a=ssrc:42 msid:s t") == "a=ssrc:<ssrc> msid"


def test_errors_hash_by_name() -> None:
    first = {
        "offers": [{"name": "x", "sdp": None, "error": {"name": "TimeoutError", "message": "a"}}]
    }
    second = {
        "offers": [{"name": "x", "sdp": None, "error": {"name": "TimeoutError", "message": "b"}}]
    }
    assert l1("media.sdp", first) == l1("media.sdp", second)
    storage = {"apis": {"localStorage": "present"}, "quota": None, "usage": None}
    errors = [{"name": "SecurityError", "message": m} for m in ("a", "b")]
    assert l1("env.storage", {**storage, "quotaError": errors[0]}) == l1(
        "env.storage", {**storage, "quotaError": errors[1]}
    )


def test_storage_hashes_what_is_there_not_what_is_stored() -> None:
    first = {
        "apis": {"localStorage": "present", "indexedDB": "present"},
        "quota": 10737418240,
        "quotaError": None,
        "usage": 0,
        "persisted": False,
        "cookieEnabled": True,
        "available": {"caches": True},
    }
    second = {**first, "quota": 10737420397, "usage": 2157}
    assert l1("env.storage", first) == l1("env.storage", second)
    blocked = {**first, "apis": {"localStorage": "SecurityError", "indexedDB": "present"}}
    assert l1("env.storage", first) != l1("env.storage", blocked)


def test_device_list_hashes_devices_without_their_ids() -> None:
    def raw(number: int) -> dict[str, Any]:
        return {
            "mediaDevices": [
                {
                    "kind": "audioinput",
                    "label": "Mic",
                    "deviceId": f"d{number}",
                    "groupId": f"g{number}",
                }
            ],
            "usb": [{"vendorId": 1, "productId": 2, "serialNumber": "S1"}],
            "hid": [],
            "serial": None,
            "bluetooth": [{"id": f"b{number}", "name": "Pods"}],
            "midi": {"inputs": [{"id": f"m{number}", "name": "Keys"}], "outputs": []},
            "errors": {"serial.getPorts": {"name": "TimeoutError", "message": f"{number} ms"}},
        }

    assert l1("hw.device-list", raw(1)) == l1("hw.device-list", raw(2))
    norm = normalize_raw("hw.device-list", raw(1))
    assert norm.hashed["mediaDevices"] == [{"kind": "audioinput", "label": "Mic"}]
    assert norm.hashed["midi"] == {"inputs": [{"name": "Keys"}], "outputs": []}
    assert norm.get("bluetoothExact") == raw(1)["bluetooth"]
    assert norm.hashed["usb"] == [{"vendorId": 1, "productId": 2}]  # not which one it is
    assert norm.get("usbExact") == raw(1)["usb"]
    other_one = {**raw(1), "usb": [{"vendorId": 1, "productId": 2, "serialNumber": "S2"}]}
    assert l1("hw.device-list", raw(1)) == l1("hw.device-list", other_one)
    plugged = {**raw(1), "usb": []}
    assert l1("hw.device-list", raw(1)) != l1("hw.device-list", plugged)


def test_sensors_hash_their_stable_members() -> None:
    sensors = {
        "sensors": [{"sensor": "Gyroscope", "present": True, "policyAllowed": True, "error": None}]
    }
    readings = [{**sensors["sensors"][0], "observedHz": hz} for hz in (59.5, 60.2)]
    assert l1("hw.generic-sensors", {"sensors": readings[:1]}) == l1(
        "hw.generic-sensors", {"sensors": readings[1:]}
    )
    absent = {"sensors": [{**readings[0], "present": False}]}
    assert l1("hw.generic-sensors", {"sensors": readings[:1]}) != l1("hw.generic-sensors", absent)
    # The error is kept only when its event comes within the collector's 300 ms.
    late = {"sensors": [{**readings[0], "error": {"name": "NotReadableError", "message": "x"}}]}
    assert l1("hw.generic-sensors", {"sensors": readings[:1]}) == l1("hw.generic-sensors", late)
    assert normalize_raw("hw.generic-sensors", late).get("sensorsExact") == late["sensors"]

    motion = {"permissionRequired": False, "policyAllowed": True, "sampled": True}
    assert l1("hw.motion-sensors", {**motion, "motionSamples": 3, "motion": "a"}) == l1(
        "hw.motion-sensors", {**motion, "motionSamples": 5, "motion": "b"}
    )


def test_derive_v3_leaves_live_fft_and_pointer_as_in_derive_v2() -> None:
    """What a normalizer would leave of them is recorded already (``audio.live.props`` and
    ``env.hardware``), and the bin count of ``audio.live.fft`` is null when the tone came late, so
    the worker leaves them out instead."""
    for signal_id in ("audio.live.fft", "hw.pointer"):
        assert get_suite("derive-v3").normalizer_for(signal_id) == get_suite(
            "derive-v2"
        ).normalizer_for(signal_id)
        assert signal_id in result.PER_VISIT


def test_derive_v3_hashes_one_browser_alike_at_each_visit(tmp_path: Path) -> None:
    """Issue #84: what derive-v2 hashes of these signals changes between visits of one browser
    (the order of a list, a time, a count, an id of the visit); what derive-v3 hashes does not."""
    names = sorted(per_visit_raws())
    hashes: dict[tuple[str, int], dict[str, str]] = {}
    for visit in range(2):
        client, _ = consistent_session(client=per_visit_raws(visit))
        root = write_bundle(tmp_path / str(visit), client, session_id=f"s_visit_{visit}")
        for suite in ("derive-v2", "derive-v3"):
            found = recompute(root, suite=suite).fingerprints["signals"]
            hashes[suite, visit] = {name: found[name]["window"]["hash"] for name in names}
    assert hashes["derive-v3", 0] == hashes["derive-v3", 1]
    for name in names:
        assert hashes["derive-v2", 0][name] != hashes["derive-v2", 1][name], name
    for name in names:
        assert (
            get_normalizer(get_suite("derive-v3").normalizer_for(name)).algo != GENERIC_NORMALIZER
        )
    # Every other signal hashes as in derive-v2.
    v2, v3 = get_suite("derive-v2").normalizers, get_suite("derive-v3").normalizers
    assert {name: algo for name, algo in v3.items() if name not in names} == dict(v2)


def test_derive_v5_is_derive_v4_with_settled_css_measurements() -> None:
    # Issue #50: derive-v4 is frozen on main, so the normalizer comes in a new suite.
    v4, v5 = get_suite("derive-v4").normalizers, get_suite("derive-v5").normalizers
    assert dict(v5) == {**v4, "css.nojs-probes": "norm-css.nojs-probes-v3"}
    assert replace(get_suite("derive-v5"), name="derive-v4", normalizers=v4) == get_suite(
        "derive-v4"
    )
    assert get_suite("derive-v6").normalizers == get_suite("derive-v5").normalizers


def test_derive_v4_is_derive_v3_with_cut_off_css_probe_sets_alike() -> None:
    # Issue #83: derive-v3 is frozen on main, so the normalizer comes in a new suite.
    v3, v4 = get_suite("derive-v3").normalizers, get_suite("derive-v4").normalizers
    assert v3["css.nojs-probes"] == "norm-css.nojs-probes-v1"
    assert dict(v4) == {**v3, "css.nojs-probes": "norm-css.nojs-probes-v2"}
    assert replace(get_suite("derive-v4"), name="derive-v3", normalizers=v3) == get_suite(
        "derive-v3"
    )
