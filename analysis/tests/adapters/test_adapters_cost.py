"""An adapter costs time in the length of what a client sends, whatever it holds.

derive-v2 runs the adapters inside ``recompute()``, over values the client chose, up to 16 MiB of
them (docs/specs/collect-payload.md, Limits). Review round 13 (analysis-rules-verdicts-r13-1) found
steps that cost time in the square of a value's length: one payload of 16 MiB, a few KiB
compressed, would have stopped the analysis for days. The regular expressions of ThumbmarkJS and
FingerprintJS are such steps, so the linear code that stands in for them is compared with them here.
"""

from __future__ import annotations

import copy
import json
import random
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from adapter_inputs import with_raw
from conftest import GOLDEN

from nunchi_analysis.adapters.evidence import RawEvidence
from nunchi_analysis.adapters.fingerprintjs import (
    CONSTANT_NAMES_MAX,
    VALID_CONTEXT_PARAMETERS,
    FingerprintJS,
    _from_insecure,
)
from nunchi_analysis.adapters.jsvalue import JS_LINE_TERMINATORS, JS_REGEX_DOT, JS_REGEX_SPACE
from nunchi_analysis.adapters.thumbmark import ThumbmarkJS, browser_from_user_agent

Chromium = tuple[RawEvidence, dict[str, Any]]

MIB = 2**20
LIMIT = 16 * MIB
"""The most bytes of decompressed request body, and of all bodies of one session."""

SECONDS = 180
"""Far above what the session below takes (about 20 s), far below what one quadratic step does."""


def _hostile_raws(raws: dict[str, dict[str, Any]]) -> None:
    """Fills the records with values that made an adapter's step cost the square of their length,
    and with lists of many small values that every model reads."""
    raws["env.navigator"].update(
        userAgent="a" * MIB + "MSIE" * (MIB // 4) + "1" * MIB + "Version/1." * (MIB // 10),
        language={"k" * MIB: {str(index): 1 for index in range(MIB // 14)}},
        plugins=[{"name": "", "description": "", "mimeTypes": []}] * (MIB // 50),
    )
    descriptors = range(MIB // 24)
    raws["media.sdp"]["offers"] = [
        {
            "name": "datachannel-av",
            "sdp": "m=audio 9 x "
            + " ".join(map(str, descriptors))
            + "".join(f"\r\na=rtpmap:{code} x/1" for code in descriptors),
        }
    ]
    raws["env.auth-payment"]["applePay"] = {
        "canMakePaymentsIsFunction": True,
        "supportsVersionMax": 1,
        "canMakePaymentsError": {"name": "InvalidAccessError", "message": "from " * (MIB // 5)},
    }
    raws["render.webgl-params"].update(
        extensions=["a"] * (MIB // 4),
        extensionConstants={"a": [["x", 1]] * (MIB // 8)},
        constants=[["x", 7936]] * (MIB // 10),
        parameters={"7936": "a" * MIB},
    )
    raws["render.canvas2d"]["variants"] += [[]] * (MIB // 3)
    raws["engine.math"]["results"].update((str(index), 0) for index in range(MIB // 12))


def test_the_worst_session_at_the_collect_limits_is_recomputed_in_time(tmp_path: Path) -> None:
    payload = json.loads((GOLDEN / "chromium" / "payload.json").read_text(encoding="utf-8"))
    _hostile_raws({record["id"]: record["raw"] for record in payload["signals"]})
    body = json.dumps(payload, separators=(",", ":"))
    raws = {record["id"]: record["raw"] for record in payload["signals"]}
    raws["env.privacy-traces"]["padding"] = [0] * ((LIMIT - len(body)) // 2 - 16)
    body = json.dumps(payload, separators=(",", ":"))
    assert LIMIT - 64 < len(body) <= LIMIT

    client = tmp_path / "client"
    client.mkdir()
    lines = [json.dumps(record, separators=(",", ":")) for record in payload["signals"]]
    (client / "signals.jsonl").write_text("".join(f"{line}\n" for line in lines), encoding="utf-8")
    script = (
        "import sys; from nunchi_analysis.recompute import recompute; "
        "print(sorted(recompute(sys.argv[1], suite='derive-v2').documents))"
    )
    # In a process of its own, so that a step gone quadratic fails the test instead of hanging it.
    run = subprocess.run(
        [sys.executable, "-c", script, str(tmp_path)],
        capture_output=True,
        text=True,
        timeout=SECONDS,
        check=False,
    )
    assert run.returncode == 0, run.stderr
    assert run.stdout.split() == [
        "['derived/adapters.json',",
        "'derived/anomalies.json',",
        "'derived/fingerprints.json']",
    ]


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
    ("variant", "key", "adapter", "size"),
    [
        ("fpjs-text", "pngSha256", FingerprintJS(), 2**20),
        ("thumbmark", "rgbaSha256", ThumbmarkJS(), 280 * 20 * 4),
    ],
)
def test_an_image_larger_than_its_canvas_is_malformed(
    chromium: Chromium, variant: str, key: str, adapter: Any, size: int
) -> None:
    evidence = chromium[0]
    entries = evidence.signals["render.canvas2d"].raw["variants"]
    named = {entry[key] for entry in entries if entry["name"] == variant}

    def sized(length: int) -> RawEvidence:
        blobs = {k: bytes(length) if k in named else v for k, v in evidence.blobs.items()}
        return RawEvidence(
            signals=evidence.signals, skipped=evidence.skipped, blobs=blobs, page=evidence.page
        )

    assert _gap(adapter.compute(sized(size)), "render.canvas2d") == set()
    (digest,) = named
    assert _gap(adapter.compute(sized(size + 1)), "render.canvas2d") == {("malformed", digest)}
