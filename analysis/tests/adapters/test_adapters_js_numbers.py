"""JavaScript ``Number()``, ``parseInt`` and ``parseFloat`` as V8 evaluates them.

The table holds what Node 24 (V8) printed for each input. The last test asks the local ``node``
again, over the table, every BMP code unit as surrounding space and seeded random strings; it is
skipped when ``node`` is not on the PATH.
"""

from __future__ import annotations

import json
import math
import random
import shutil
import subprocess

import pytest

from nunchi_analysis.adapters.jsvalue import (
    UNDEFINED,
    TypedArray,
    as_js_number,
    js_number_to_string,
    js_parse_float,
    js_parse_int,
    utf16_units,
)


def _text(*parts: str | int) -> str:
    """Text and code points joined, so that spaces and digits outside ASCII read plainly here."""
    return "".join(chr(part) if isinstance(part, int) else part for part in parts)


def _show(number: float) -> str:
    """``String(number)``, with ``-0`` for negative zero (as ``Object.is`` tells it apart)."""
    if number == 0 and math.copysign(1, number) < 0:
        return "-0"
    return js_number_to_string(number)


def _ours(text: str) -> list[str]:
    """``[Number(text), parseInt(text), parseInt(text, 10), parseFloat(text)]``, printed."""
    return [
        _show(as_js_number(text)),
        _show(js_parse_int(text)),
        _show(js_parse_int(text, 10)),
        _show(js_parse_float(text)),
    ]


V8_SPACES = (
    *(0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680),
    *range(0x2000, 0x200B),
    *(0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF),
)
"""The code units V8 skips around a number: WhiteSpace and LineTerminator. Python's whitespace
also has U+001C..U+001F and U+0085, and lacks U+FEFF."""

HALF_MIN = "0." + str(5**1075).rjust(1075, "0")
"""2**-1075 written out exactly: halfway between 0 and the smallest subnormal, so it rounds to
even (0), while a nonzero digit anywhere after it rounds up (V8 keeps 772 digits and remembers
that it dropped a nonzero one)."""

# (id, input, (Number, parseInt, parseInt(_, 10), parseFloat) as Node 24 prints them)
V8_CASES = [
    ("empty", "", ("0", "NaN", "NaN", "NaN")),
    ("spaces-only", "   ", ("0", "NaN", "NaN", "NaN")),
    ("every-js-space-around", _text(*V8_SPACES, "12", *V8_SPACES), ("12", "12", "12", "12")),
    ("bom", _text(0xFEFF, "7"), ("7", "7", "7", "7")),
    ("line-separators", _text(0x2028, "-3", 0x2029), ("-3", "-3", "-3", "-3")),
    ("ideographic-space-nbsp", _text(0x3000, "5", 0xA0), ("5", "5", "5", "5")),
    ("tab-newline-hex", _text(0x20, 0x09, 0x0A, "0x1A", 0x0D), ("26", "26", "0", "0")),
    ("nel-is-not-space", _text(0x85, "5"), ("NaN", "NaN", "NaN", "NaN")),
    ("file-separator-is-not-space", _text(0x1C, "5"), ("NaN", "NaN", "NaN", "NaN")),
    ("trailing-unit-separator", _text("5", 0x1F), ("NaN", "5", "5", "5")),
    ("mongolian-vowel-separator", _text(0x180E, "5"), ("NaN", "NaN", "NaN", "NaN")),
    ("zero-width-space", _text(0x200B, "5"), ("NaN", "NaN", "NaN", "NaN")),
    ("hex", "0x1F", ("31", "31", "0", "0")),
    ("hex-upper", "0X1f", ("31", "31", "0", "0")),
    ("minus-hex", "-0x10", ("NaN", "-16", "-0", "-0")),
    ("plus-hex", "+0x10", ("NaN", "16", "0", "0")),
    ("bare-0x", "0x", ("NaN", "NaN", "0", "0")),
    ("0x-junk", "0xg", ("NaN", "NaN", "0", "0")),
    ("octal", "0o17", ("15", "0", "0", "0")),
    ("octal-upper", "0O17", ("15", "0", "0", "0")),
    ("binary", "0b101", ("5", "0", "0", "0")),
    ("binary-bad-digit", "0B2", ("NaN", "0", "0", "0")),
    ("octal-bad-digit", "0o8", ("NaN", "0", "0", "0")),
    ("hex-separator", "0x1_0", ("NaN", "1", "0", "0")),
    (
        "hex-tie-to-even-down",
        "0x20000000000001",
        ("9007199254740992", "9007199254740992", "0", "0"),
    ),
    ("hex-tie-to-even-up", "0x20000000000003", ("9007199254740996", "9007199254740996", "0", "0")),
    ("binary-54-ones", "0b" + "1" * 54, ("18014398509481984", "0", "0", "0")),
    ("hex-past-the-range", "0x" + "f" * 300, ("Infinity", "Infinity", "0", "0")),
    ("infinity", "Infinity", ("Infinity", "NaN", "NaN", "Infinity")),
    ("minus-infinity", "-Infinity", ("-Infinity", "NaN", "NaN", "-Infinity")),
    ("plus-infinity", "+Infinity", ("Infinity", "NaN", "NaN", "Infinity")),
    ("infinity-lowercase", "infinity", ("NaN", "NaN", "NaN", "NaN")),
    ("infinity-uppercase", "INFINITY", ("NaN", "NaN", "NaN", "NaN")),
    ("infinity-junk", "Infinityx", ("NaN", "NaN", "NaN", "Infinity")),
    ("inf", "inf", ("NaN", "NaN", "NaN", "NaN")),
    ("nan", "nan", ("NaN", "NaN", "NaN", "NaN")),
    ("numeric-separator", "1_000", ("NaN", "1", "1", "1")),
    ("arabic-indic-digit", _text(0x0663), ("NaN", "NaN", "NaN", "NaN")),
    ("fullwidth-digit", _text(0xFF13), ("NaN", "NaN", "NaN", "NaN")),
    ("mathematical-digit", _text(0x1D7D1), ("NaN", "NaN", "NaN", "NaN")),
    ("ascii-then-arabic-indic", _text("12", 0x0663), ("NaN", "12", "12", "12")),
    ("unicode-minus-sign", _text(0x2212, "1"), ("NaN", "NaN", "NaN", "NaN")),
    ("lone-surrogate-first", _text(0xD800, "5"), ("NaN", "NaN", "NaN", "NaN")),
    ("lone-surrogate-last", _text("5", 0xD800), ("NaN", "5", "5", "5")),
    ("trailing-dot", "1.", ("1", "1", "1", "1")),
    ("leading-dot", ".5", ("0.5", "NaN", "NaN", "0.5")),
    ("signed-fraction-exponent", "-.5e-3", ("-0.0005", "NaN", "NaN", "-0.0005")),
    ("dangling-e", "1e", ("NaN", "1", "1", "1")),
    ("dangling-e-sign", "1e+", ("NaN", "1", "1", "1")),
    ("dot-only", ".", ("NaN", "NaN", "NaN", "NaN")),
    ("two-signs", "+-1", ("NaN", "NaN", "NaN", "NaN")),
    ("sign-then-space", "- 1", ("NaN", "NaN", "NaN", "NaN")),
    ("negative-zero", "-0", ("-0", "-0", "-0", "-0")),
    ("leading-zeros", "00010", ("10", "10", "10", "10")),
    ("units", "12px", ("NaN", "12", "12", "12")),
    ("exponent-then-units", "1.5e3px", ("NaN", "1", "1", "1500")),
    ("spaced-signed-exponent", "  -12.5e-1  ", ("-1.25", "-12", "-12", "-1.25")),
    ("exponent-overflow", "1e1000", ("Infinity", "1", "1", "Infinity")),
    ("exponent-underflow", "-1e-1000", ("-0", "-1", "-1", "-0")),
    ("401-digits", "1" + "0" * 400, ("Infinity", "Infinity", "Infinity", "Infinity")),
    ("5000-nines", "9" * 5000, ("Infinity", "Infinity", "Infinity", "Infinity")),
    ("half-the-smallest-subnormal", HALF_MIN, ("0", "0", "0", "0")),
    ("above-it-past-772-digits", HALF_MIN + "0" * 30 + "1", ("5e-324", "0", "0", "5e-324")),
    (
        "halfway-past-the-largest-double",
        str(2**1024 - 2**970),
        ("Infinity", "Infinity", "Infinity", "Infinity"),
    ),
    (
        "just-below-that",
        str(2**1024 - 2**970 - 1),
        (
            "1.7976931348623157e+308",
            "1.7976931348623157e+308",
            "1.7976931348623157e+308",
            "1.7976931348623157e+308",
        ),
    ),
]


@pytest.mark.parametrize(
    ("text", "expected"), [case[1:] for case in V8_CASES], ids=[case[0] for case in V8_CASES]
)
def test_numbers_parse_as_v8_parses_them(text: str, expected: tuple[str, ...]) -> None:
    assert _ours(text) == list(expected)


def test_only_javascript_whitespace_surrounds_a_number() -> None:
    every = range(0x10000)
    assert [c for c in every if as_js_number(_text(c, "+1", c)) == 1] == list(V8_SPACES)
    for parse in (js_parse_int, lambda text: js_parse_int(text, 10), js_parse_float):
        assert [c for c in every if parse(_text(c, "-1")) == -1] == list(V8_SPACES)


def test_to_number_reads_an_object_by_its_string() -> None:
    # Node 24: Number([]) is 0, Number([" 5 "]) 5, Number([1, 2]) NaN, Number([[7]]) 7, ...
    assert as_js_number([]) == 0
    assert as_js_number([" 5 "]) == 5
    assert math.isnan(as_js_number([1, 2]))
    assert as_js_number([[7]]) == 7
    assert as_js_number(["0x1F"]) == 31
    assert as_js_number([None]) == 0 and as_js_number([UNDEFINED]) == 0
    assert as_js_number(TypedArray("Float32Array", [1.5])) == 1.5
    assert math.isnan(as_js_number({}))
    assert (as_js_number(True), as_js_number(None)) == (1, 0)
    assert math.isnan(as_js_number(UNDEFINED))
    assert as_js_number(10**400) == math.inf  # JSON.parse reads such a literal as Infinity


def test_parse_int_takes_no_other_radix() -> None:
    with pytest.raises(ValueError, match="radix"):
        js_parse_int("10", 16)


NODE = shutil.which("node")
V8_SCRIPT = """
const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
const show = (x) => (Object.is(x, -0) ? "-0" : String(x));
process.stdout.write(JSON.stringify(input.map((units) => {
  const s = units.map((u) => String.fromCharCode(u)).join("");
  return [Number(s), parseInt(s), parseInt(s, 10), parseFloat(s)].map(show);
})));
"""
PIECES = [
    *"0159.eE+-xXoObBafg_ ",
    *("00", "12", "Infinity", "infinity", "NaN"),
    *map(chr, (0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0xA0, 0x1680, 0x2000, 0x200A, 0x2028, 0x2029)),
    *map(chr, (0x202F, 0x205F, 0x3000, 0xFEFF, 0x85, 0x1C, 0x1F, 0x180E, 0x200B, 0x2212)),
    *map(chr, (0x0663, 0xFF13, 0x1D7D1, 0xD800, 0xDC00)),
]


def _units(text: str) -> list[int]:
    data = utf16_units(text)
    return [int.from_bytes(data[i : i + 2], "big") for i in range(0, len(data), 2)]


@pytest.mark.skipif(NODE is None, reason="node is not on the PATH")
def test_numbers_parse_as_the_local_node_parses_them() -> None:
    rng = random.Random(9)
    texts = [text for _, text, _ in V8_CASES]
    texts += [_text(c, "+1", c) for c in range(0x10000)]
    texts += ["".join(rng.choices(PIECES, k=rng.randint(0, 7))) for _ in range(5000)]
    run = subprocess.run(
        [str(NODE), "-e", V8_SCRIPT],
        input=json.dumps([_units(text) for text in texts]),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
        timeout=120,
    )
    v8 = json.loads(run.stdout)
    assert v8[: len(V8_CASES)] == [list(expected) for _, _, expected in V8_CASES]
    differ = [(ascii(t), _ours(t), e) for t, e in zip(texts, v8, strict=True) if _ours(t) != e]
    assert differ == []
