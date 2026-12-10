"""What the adapters may cost ``recompute()``, whatever a client sends.

derive-v2 runs them over values the client chose, up to 16 MiB of them for a few KiB of compressed
request (docs/specs/collect-payload.md, Limits). Review rounds 13 and 14
(analysis-rules-verdicts-r13-1) found steps that cost time in the square of a value's length, and
values that the libraries' own serializers turn into minutes and GiB in their length alone. So the
adapters read no record over ``RAW_MAX``, and no step is quadratic below it. The linear code that
stands in for the libraries' regular expressions is compared with them here.
"""

from __future__ import annotations

import copy
import json
import random
import re
import subprocess
import sys
import tracemalloc
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from adapter_inputs import complete, with_raw

from nunchi_analysis.adapters.evidence import (
    RAW_MAX,
    RAW_MAX_OF,
    RAW_VERSIONS,
    VOICES_MAX,
    RawEvidence,
)
from nunchi_analysis.adapters.fingerprintjs import (
    CONSTANT_NAMES_MAX,
    VALID_CONTEXT_PARAMETERS,
    FingerprintJS,
    _from_insecure,
)
from nunchi_analysis.adapters.jsvalue import JS_LINE_TERMINATORS, JS_REGEX_DOT, JS_REGEX_SPACE
from nunchi_analysis.adapters.normalize import canonical_bytes
from nunchi_analysis.adapters.registry import ADAPTERS, get_adapter
from nunchi_analysis.adapters.report import adapters_document
from nunchi_analysis.adapters.thumbmark import ThumbmarkJS, browser_from_user_agent
from nunchi_analysis.adapters.vendor_models import MeasurementSetModel
from nunchi_analysis.canonical import canonical_fits

Chromium = tuple[RawEvidence, dict[str, Any]]

MIB = 2**20

SECONDS = 120
"""The most time ``recompute()`` may take for a session with every record at the limit, which is
up to 18 s on a desktop computer."""

PEAK_MIB = 400
"""The most memory the process that runs it may take: up to 120 MiB."""

# For every signal an adapter reads, a field whose value goes as far as any through the adapters.
FIELDS: dict[str, tuple[Any, ...]] = {
    "audio.live.props": ("baseLatency",),
    "audio.offline.compressor": ("sumAbs",),
    "audio.offline.variants": ("variants", 0, "destinationMaxChannelCount"),
    "audio.speech-voices": ("voices", 0, "name"),
    "css.media-queries": ("matches", "(prefers-reduced-motion: reduce)"),
    "css.system-colors": ("colors", "Canvas"),
    "css.system-fonts": ("keywords", 0, "family"),
    "engine.math": ("nanSignByte",),
    "env.api-surface": ("probes", "str:window.browser"),
    "env.auth-payment": ("applePay", "supportsVersionMax"),
    "env.hardware": ("maxTouchPoints",),
    "env.intl": ("timeZone",),
    "env.navigator": ("language",),
    "env.privacy-traces": ("attributionSourceId",),
    "env.screen": ("colorDepth",),
    "env.storage": ("quota",),
    "env.uach": ("platform",),
    "ext.adblock": ("blockedSelectors",),
    "media.sdp": ("offers", 0, "sdp"),
    "media.video-codecs": ("decoding",),
    "net.http.headers": ("headers", 1, 1),
    "net.ip.intel": ("ip",),
    "render.canvas2d": ("variants", 0, "width"),
    "render.domrect-svg": ("svgTextLength",),
    "render.fonts": ("probeSets", "thumbmark-90", "fonts", "Arial"),
    "render.mathml": ("widths",),
    "render.webgl-image": ("variants", 0, "width"),
    "render.webgl-params": ("vendor",),
    "render.webgpu": ("adapters", 0, "info", "vendor"),
    "storage.persistence-audit": ("firstPartyId",),
}
# A value of that many bytes of canonical JSON, or one or two fewer.
VALUES: dict[str, Callable[[int], Any]] = {
    "typed-arrays": lambda size: {"$js": "Uint8Array", "v": [0] * ((size - 28) // 2)},
    "long-strings": lambda size: "a" * (size - 2),
    "repeated-names": lambda size: ["a"] * ((size - 2) // 4),
}


def _put(raw: Any, path: tuple[Any, ...], value: Any) -> None:
    for key in path[:-1]:
        raw = raw[key]
    raw[path[-1]] = value


def _limit(signal: str) -> int:
    return RAW_MAX_OF.get(signal, RAW_MAX)


def _fill(raws: dict[str, dict[str, Any]], signal: str, value: Callable[[int], Any]) -> None:
    """Puts ``value`` in the signal's field, so long that the record is just within its limit."""
    raw, path, limit = raws[signal], FIELDS[signal], _limit(signal)
    _put(raw, path, None)
    _put(raw, path, value(limit - len(canonical_bytes(raw)) + len("null")))
    assert limit - 8 < len(canonical_bytes(raw)) <= limit


def _write_records(root: Path, raws: dict[str, dict[str, Any]]) -> None:
    for directory, server in (("client", False), ("network", True)):
        (root / directory).mkdir()
        lines = [
            json.dumps(
                {"id": signal, "v": RAW_VERSIONS[signal], "ctx": "server" if server else "window",
                 "ok": True, "err": None, "ms": 0, "runs": 1, "raw": raw},
                separators=(",", ":"),
            )
            for signal, raw in raws.items()
            if signal.startswith(("net.", "storage.")) is server
        ]  # fmt: skip
        path = root / directory / "signals.jsonl"
        path.write_text("".join(f"{line}\n" for line in lines), encoding="utf-8")


RECOMPUTE = """
import sys
from nunchi_analysis.recompute import recompute

documents = len(recompute(sys.argv[1], suite="derive-v2").documents)
try:
    import resource
except ImportError:  # Windows: PROCESS_MEMORY_COUNTERS.PeakWorkingSetSize of this process (-1)
    import ctypes
    counters = (ctypes.c_size_t * 9)(72)
    process = ctypes.c_void_p(-1)
    assert ctypes.windll.psapi.GetProcessMemoryInfo(process, ctypes.byref(counters), 72)
    peak = counters[1]
else:
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    peak *= 1 if sys.platform == "darwin" else 1024
print(documents, peak // 2**20)
"""


def _recompute(root: Path, seconds: int = SECONDS) -> None:
    """``recompute()`` within the limits of time and memory, in a process of its own: a step gone
    quadratic fails the test instead of hanging it."""
    run = subprocess.run(
        [sys.executable, "-c", RECOMPUTE, str(root)],
        capture_output=True,
        text=True,
        timeout=seconds,
        check=False,
    )
    assert run.returncode == 0, run.stderr
    documents, peak = map(int, run.stdout.split())
    assert documents == 3
    assert 10 < peak < PEAK_MIB


def _raws(chromium: Chromium) -> dict[str, dict[str, Any]]:
    signals = complete(chromium[0]).signals
    raws = {signal: copy.deepcopy(signals[signal].raw) for signal in FIELDS}
    voice = {"voiceURI": "x", "name": "x", "lang": "en", "localService": True, "default": True}
    raws["audio.speech-voices"]["voices"] = [voice]  # the vector has none
    raws["env.auth-payment"]["applePay"]["canMakePaymentsIsFunction"] = True
    return raws


def test_the_fields_name_every_signal_an_adapter_reads() -> None:
    assert set(FIELDS) == set(RAW_VERSIONS)
    assert set(FIELDS) == {r.signal for adapter in ADAPTERS for r in adapter.requires}


@pytest.mark.parametrize("kind", sorted(VALUES))
def test_every_record_at_the_limit(kind: str, chromium: Chromium, tmp_path: Path) -> None:
    raws = _raws(chromium)
    for signal in FIELDS:
        _fill(raws, signal, VALUES[kind])
    _write_records(tmp_path, raws)
    _recompute(tmp_path)


ROOM = RAW_MAX - 4096
"""What a record whose other values stay as they are has room for."""


def _offer(size: int) -> list[dict[str, str]]:
    codes = range(size // 24)
    lines = ["m=audio 9 x " + " ".join(map(str, codes)), *(f"a=rtpmap:{c} x/1" for c in codes)]
    return [{"name": "datachannel-av", "sdp": "\n".join(lines)}]


# What made a step cost the square of its length (r13-1): where it is read, and the value.
TEXTS: dict[str, tuple[str, tuple[str, ...], Any]] = {
    "letters": ("env.navigator", ("userAgent",), "a" * ROOM),
    "names": ("env.navigator", ("userAgent",), "MSIE" * (ROOM // 4)),
    "digits": ("env.navigator", ("userAgent",), "MSIE " + "1" * ROOM),
    "versions": ("env.navigator", ("userAgent",), "Version/1." * (ROOM // 10)),
    "dots": ("env.navigator", ("userAgent",), "Version/" + "1." * (ROOM // 2)),
    "codecs": ("media.sdp", ("offers",), _offer(ROOM)),
    "words": (
        "env.auth-payment",
        ("applePay", "canMakePaymentsError"),
        {"name": "InvalidAccessError", "message": "from " * (ROOM // 5)},
    ),
}


@pytest.mark.parametrize("text", sorted(TEXTS))
def test_a_text_made_for_a_step(text: str, chromium: Chromium, tmp_path: Path) -> None:
    signal, path, value = TEXTS[text]
    raws = _raws(chromium)
    _put(raws[signal], path, value)
    assert RAW_MAX // 2 < len(canonical_bytes(raws[signal])) <= RAW_MAX
    _write_records(tmp_path, raws)
    _recompute(tmp_path, seconds=15)


# -- the limit ------------------------------------------------------------------------------------


def _filled(chromium: Chromium, signal: str, extra: int = 0) -> RawEvidence:
    """The evidence with ``signal`` filled to the limit, and ``extra`` bytes over it."""
    raws = _raws(chromium)
    padded = raws[signal]
    padded["padding"] = ""
    padded["padding"] = "x" * (_limit(signal) - len(canonical_bytes(padded)) + extra)
    assert len(canonical_bytes(padded)) == _limit(signal) + extra
    return complete(chromium[0]).replace(raw=raws)


@pytest.mark.parametrize("signal", sorted(FIELDS))
def test_a_record_over_the_limit_is_malformed_for_every_adapter(
    signal: str, chromium: Chromium
) -> None:
    at_limit, over = _filled(chromium, signal), _filled(chromium, signal, extra=1)
    readers = 0
    for adapter in ADAPTERS:
        before, after = adapter.compute(at_limit), adapter.compute(over)
        if signal not in {requirement.signal for requirement in adapter.requires}:
            assert after == before, adapter.id
            continue
        assert "malformed" not in {m.reason for m in before.missing if m.signal == signal}
        gaps = [m.reason for m in after.missing if m.signal == signal]
        assert set(gaps) <= {"malformed"}, adapter.id
        readers += bool(gaps)
        if isinstance(adapter, MeasurementSetModel):
            read = [
                m.name for m in adapter.measurements if signal in {r.signal for r in m.requires}
            ]
            assert read and not set(read) & set(after.components), adapter.id
    assert readers or signal == "audio.live.props"  # which FingerprintJS reads elsewhere only


@pytest.mark.parametrize("signal", ["net.http.headers", "net.ip.intel"])
def test_the_connections_of_a_visit_are_no_part_of_the_limit(
    signal: str, chromium: Chromium
) -> None:
    # evidence-bundle.md, "Primary connection": the capture server repeats there the fields of
    # every connection. A visit of 64 with 3 KB of cookies passes RAW_MAX.
    one = complete(chromium[0])
    raw = {**one.signals[signal].raw, "connId": "c0", "pad": "x" * 16_000}
    many = with_raw(one, signal, **raw, connections=[raw] * 128)
    assert many.signals[signal].ctx == "server"
    read = 0
    for adapter in ADAPTERS:
        before, after = adapter.compute(one), adapter.compute(many)
        assert after == before, adapter.id
        read += signal in {requirement.signal for requirement in adapter.requires}
    assert read


def _linux_voices(count: int) -> list[dict[str, Any]]:
    """Voices as Firefox on Linux lists those of speech-dispatcher."""
    return [
        {
            "default": False,
            "lang": "af",
            "localService": True,
            "name": f"Afrikaans+variant {index}",
            "voiceURI": f"urn:moz-tts:speechd:Afrikaans%2Bvariant%20{index}?af",
        }
        for index in range(count)
    ]


@pytest.mark.parametrize("count", [840, 8_611, 14_805])
def test_the_voices_of_firefox_on_linux_are_read(chromium: Chromium, count: int) -> None:
    # r15-2: most Firefox browsers there list 8,611 to 14,805 (Mozilla bug 2043374).
    raw = {"voices": _linux_voices(count)}
    assert (len(canonical_bytes(raw)) > RAW_MAX) == (count > 840)
    _check_voices(chromium, raw, read=True)


@pytest.mark.parametrize("count", [VOICES_MAX, VOICES_MAX + 1])
def test_no_more_voices_are_read(chromium: Chromium, count: int) -> None:
    raw = {"voices": [{"name": "x"}] * count}
    assert len(canonical_bytes(raw)) < RAW_MAX_OF["audio.speech-voices"]
    _check_voices(chromium, raw, read=count == VOICES_MAX)


def _check_voices(chromium: Chromium, raw: dict[str, Any], *, read: bool) -> None:
    evidence = complete(chromium[0]).replace(raw={"audio.speech-voices": raw})
    for adapter in (get_adapter("fingerprint-pro-model-v1"), ThumbmarkJS()):
        result = adapter.compute(evidence)
        assert (result.value is not None) == read, adapter.id
        assert _gap(result, "audio.speech-voices") == (set() if read else {("malformed", "voices")})


def test_canonical_fits_counts_the_canonical_form() -> None:
    rng = random.Random(0)
    scalars = [None, True, False, 0, -1, 2**53, 2**70, 0.1, -0.0, 1e300, "", "a", "é", "\n", '"',
               chr(0x1F600), "x" * 40]  # fmt: skip

    def value(depth: int) -> Any:
        kind = rng.random()
        if depth == 0 or kind < 0.4:
            return rng.choice(scalars)
        items = [value(depth - 1) for _ in range(rng.randint(0, 4))]
        if kind < 0.7:
            return items
        return {rng.choice(["a", "é", "\t", "long key"]) + str(i): v for i, v in enumerate(items)}

    for _ in range(2000):
        made = value(4)
        size = len(canonical_bytes(made))
        assert canonical_fits(made, size) and not canonical_fits(made, size - 1), repr(made)
    for text in ("\ud800", {"a": "\ud800" * 100}, [2**2000]):  # no canonical form: no error here
        canonical_fits(text, 10)


def test_canonical_fits_stops_at_the_limit() -> None:
    class Counted(list[Any]):
        read = 0

        def __iter__(self) -> Iterator[Any]:
            for item in super().__iter__():
                Counted.read += 1
                yield item

    assert not canonical_fits(Counted([0] * 10**6), 1000) and Counted.read == 0
    nested = Counted([Counted([0] * 10)] * 90)
    assert not canonical_fits(nested, 1000) and 0 < Counted.read < 1000
    assert not canonical_fits({"a" * 10**6: 0}, 1000)
    deep: Any = 0
    for _ in range(10**5):
        deep = [deep]
    assert not canonical_fits(deep, 1000)


def test_a_record_over_the_limit_costs_the_adapters_nothing(chromium: Chromium) -> None:
    # r14: 16 MiB of typed array took 138 s and 1.5 GiB, a 16 MiB user agent 2.2 GiB.
    evidence = complete(chromium[0])
    signals = evidence.signals
    over = evidence.replace(
        raw={
            "env.screen": {**signals["env.screen"].raw, "colorDepth": VALUES["typed-arrays"](MIB)},
            "env.navigator": {
                **signals["env.navigator"].raw,
                "userAgent": "Chrome/" + "1." * (MIB // 2),
            },
        }
    )
    tracemalloc.start()
    try:
        document = adapters_document(over, suite="derive-v2", session_id="s_over")
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert len(document["adapters"]) == len(ADAPTERS)
    assert peak < 8 * MIB


# -- the linear code against the libraries' regular expressions ----------------------------------

VERSION = r"(?P<version>\d+(?:\.\d+)+)"
# src/functions/getBrowser of ThumbmarkJS 1.13.0, in its order.
REFERENCE = [
    re.compile(pattern, re.ASCII)
    for pattern in (
        rf"(?P<name>SamsungBrowser)/{VERSION}",
        rf"(?P<name>EdgA|EdgiOS|Edg)/{VERSION}",
        rf"(?P<name>OPR|OPX)/{VERSION}",
        rf"(?P<name>Opera)[{JS_REGEX_SPACE}/]{VERSION}",
        rf"(?P<name>Opera Mini)/{VERSION}",
        rf"(?P<name>Opera Mobi)/{VERSION}",
        rf"(?P<name>Vivaldi)/{VERSION}",
        rf"(?P<name>CriOS)/{VERSION}",
        rf"(?P<name>FxiOS)/{VERSION}",
        rf"(?P<name>Chrome|Chromium)/{VERSION}",
        rf"(?P<name>Firefox|Waterfox|Iceweasel|IceCat)/{VERSION}",
        rf"Version/(?P<version>[\d.]+){JS_REGEX_DOT}*Safari/[\d.]+",
        r"(?P<name>Safari)/(?P<version>[\d.]+)",
        rf"(?P<name>MSIE|Trident|IEMobile){JS_REGEX_DOT}+?{VERSION}",
        rf"(?P<name>[A-Za-z]+)/{VERSION}",
    )
]
NAMES = {"Edg": "Edge", "EdgA": "Edge", "EdgiOS": "Edge", "OPR": "Opera", "OPX": "Opera",
         "CriOS": "Chrome", "FxiOS": "Firefox"}  # fmt: skip


def _reference_browser(ua: str) -> dict[str, str]:
    for index, pattern in enumerate(REFERENCE):
        match = pattern.search(ua)
        if index == 11:  # one pattern in the library: the alternative that matches first wins
            other = REFERENCE[12].search(ua)
            if match and other and other.start() < match.start():
                match = other
        if match:
            name = match.groupdict().get("name", "Safari")
            return {"name": NAMES.get(name, name), "version": match["version"]}
    return {"name": "unknown", "version": "unknown"}


WORDS = ["Version/", "Safari/", "MSIE", "Trident", "IEMobile", "Chrome/", "Firefox/", "Opera ",
         "a", "Z", "ab/", "/", " ", ".", "..", "1", "23", "4.5", "6.7.8", "1.", ".9", ";", "é",
         *JS_LINE_TERMINATORS]  # fmt: skip


@pytest.mark.parametrize("seed", range(20))
def test_thumbmarkjs_names_the_browser_its_patterns_name(seed: int) -> None:
    rng = random.Random(seed)
    rare = [word for word in WORDS if word not in ("Chrome/", "Firefox/", "Opera ")]
    for _ in range(1500):
        ua = "".join(rng.choices(rng.choice((WORDS, rare)), k=rng.randint(1, 14)))
        assert browser_from_user_agent(ua) == _reference_browser(ua), repr(ua)


INSECURE = re.compile(rf"\bfrom\b{JS_REGEX_DOT}*\binsecure\b", re.IGNORECASE | re.ASCII)


def test_fingerprintjs_finds_an_insecure_context_as_its_pattern_does() -> None:
    rng = random.Random(0)
    words = ["from", "FROM", "fromm", "insecure", "Insecure", "xinsecure", " ", "a", "é", "-",
             *JS_LINE_TERMINATORS]  # fmt: skip
    found = 0
    for _ in range(20000):
        message = "".join(rng.choices(words, k=rng.randint(1, 10)))
        assert _from_insecure(message) == bool(INSECURE.search(message)), repr(message)
        found += _from_insecure(message)
    assert found > 100


# -- what no browser sends ----------------------------------------------------------------------


def _gap(result: Any, signal: str) -> set[tuple[str, str | None]]:
    return {(m.reason, m.field) for m in result.missing if m.signal == signal}


def test_a_repeated_webgl_name_is_malformed(chromium: Chromium) -> None:
    evidence = chromium[0]
    raw = evidence.signals["render.webgl-params"].raw
    again = with_raw(evidence, "render.webgl-params", extensions=raw["extensions"] * 2)
    assert _gap(FingerprintJS().compute(again), "render.webgl-params") == {
        ("malformed", "extensions")
    }
    # Two names may share a parameter: BLEND_EQUATION and BLEND_EQUATION_RGB do.
    codes = [code for _, code in raw["constants"] if code in VALID_CONTEXT_PARAMETERS]
    assert max(codes.count(code) for code in codes) == 2 < CONSTANT_NAMES_MAX
    for names, gap in (
        (CONSTANT_NAMES_MAX, set()),
        (CONSTANT_NAMES_MAX + 1, {("malformed", "constants")}),
    ):
        constants = [[f"NAME_{index}", 7936] for index in range(names)]
        many = with_raw(evidence, "render.webgl-params", constants=constants)
        assert _gap(FingerprintJS().compute(many), "render.webgl-params") == gap


def test_a_webgl_name_becomes_text_as_in_javascript(chromium: Chromium) -> None:
    # r16-1: no browser names a constant by a list, and JavaScript would join it.
    odd, text = (
        [["a", None, ["b"]], {"c": 1}, None, True],
        ["a,,b", "[object Object]", "null", "true"],
    )
    evidence = with_raw(
        chromium[0],
        "render.webgl-params",
        contextAttributes=[[name, 1] for name in odd],
        constants=[[name, 1] for name in odd],
        extensions=["x"],
        extensionConstants={"x": [[name, 1] for name in odd]},
    )
    component = FingerprintJS().compute(evidence).components["webGlExtensions"]
    for name in ("contextAttributes", "parameters", "extensionParameters"):
        assert sorted(component[name]) == sorted(f"{part}=1" for part in text), name


@pytest.mark.parametrize(
    "lines",
    [
        ["m=audio 9 x 96 97 96"],
        ["m=audio 9 x 96", "a=rtpmap:96 a/1 rtpmap:97 b/1"],
        ["a=fmtp:rtpmap:96 a/1"],
    ],
    ids=["descriptor-twice", "two-attributes", "attribute-in-attribute"],
)
def test_an_offer_no_browser_makes_is_malformed(chromium: Chromium, lines: list[str]) -> None:
    raw = copy.deepcopy(chromium[0].signals["media.sdp"].raw)
    offer = next(o for o in raw["offers"] if o["name"] == "datachannel-av")
    offer["sdp"] = "\r\n".join(lines)
    result = ThumbmarkJS().compute(chromium[0].replace(raw={"media.sdp": raw}))
    assert _gap(result, "media.sdp") == {("malformed", "offers[datachannel-av].sdp")}


@pytest.mark.parametrize(
    ("signal", "variant", "key", "adapter", "size"),
    [
        ("render.canvas2d", "fpjs-text", "pngSha256", FingerprintJS(), 2**20),
        ("render.canvas2d", "thumbmark", "rgbaSha256", ThumbmarkJS(), 280 * 20 * 4),
        ("render.webgl-image", "thumbmark", "rgbaSha256", ThumbmarkJS(), 200 * 100 * 4),
        ("audio.offline.variants", "thumbmark", "pcmSha256", ThumbmarkJS(), 5000 * 4),
        ("audio.offline.compressor", None, "pcmSha256", FingerprintJS(), 5000 * 4),
    ],
)
def test_a_blob_longer_than_the_library_makes_is_malformed(
    chromium: Chromium, signal: str, variant: str | None, key: str, adapter: Any, size: int
) -> None:
    evidence = chromium[0]
    raw = evidence.signals[signal].raw
    entries = [raw] if variant is None else [e for e in raw["variants"] if e["name"] == variant]
    (digest,) = {entry[key] for entry in entries}

    def sized(length: int) -> RawEvidence:
        blobs = {**evidence.blobs, digest: bytes(length)}
        return RawEvidence(
            signals=evidence.signals, skipped=evidence.skipped, blobs=blobs, page=evidence.page
        )

    assert _gap(adapter.compute(sized(size)), signal) == set()
    assert _gap(adapter.compute(sized(size + 4)), signal) == {("malformed", digest)}
