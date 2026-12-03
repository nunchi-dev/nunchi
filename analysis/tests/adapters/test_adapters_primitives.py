"""JavaScript semantics and hash primitives, checked against values computed by the libraries'
own JavaScript (Node 24 running FingerprintJS 5.3.0, ThumbmarkJS 1.13.0 and murmurhash-js)."""

from __future__ import annotations

import json
import math
import random
from typing import Any

import pytest

from nunchi_analysis.adapters.base import DETAIL_MAX, TEXT_MAX, Missing
from nunchi_analysis.adapters.hashing import (
    murmur3_x64_128_hex,
    murmur3_x86_32_latin1,
    murmur3_x86_128_le_hex,
)
from nunchi_analysis.adapters.jsvalue import (
    UNDEFINED,
    JsError,
    TypedArray,
    combine_surrogates,
    decode_js,
    encode_js,
    escape_lone_surrogates,
    is_integer_key,
    js_length,
    js_math_round,
    js_number_to_string,
    js_own_keys,
    js_parse_float,
    js_parse_int,
    js_sort,
    js_string,
    js_substring,
    js_trim,
    json_quote,
    json_stringify,
    utf8_like_text_encoder,
)
from nunchi_analysis.adapters.normalize import canonical_json
from nunchi_analysis.adapters.thumbmark import stable_stringify

# (input, FingerprintJS x64hash128, ThumbmarkJS hash, murmurhash3_32_gc(input, 256))
HASH_VECTORS = [
    ("", "00000000000000000000000000000000", "00000000000000000000000000000000", 1164980575),
    ("a", "85555565f6597889e6b53a48510e895a", "3c9394a71bb056551bb056551bb05655", 2745892460),
    (
        "hello world",
        "533f6046eb7f610eab97467d60eb63b1",
        "881ab2c0e1c1f3141a150d1c2c9e0c9b",
        1085269107,
    ),
    ("x" * 16, "68ccbbacd92543dd6d7d20e2c261c3b0", "3de04b70dadd9287c0be2b0745c8779e", 3757763048),
    ("x" * 31, "887b5e1ecbc9ba741899acd5e8e69db3", "7a59016fe28f784066f31b2ef7224fc0", 2526517222),
    (
        "Cwm fjordbank gly \U0001f603",
        "14c21c4d70ebb92f9449b4a09368ba03",
        "0e72514e49fbd1d7b53c440ceadf40fa",
        2470693580,
    ),
    (
        "\ud55c\uad6d\uc5b4 \ud14c\uc2a4\ud2b8",
        "4df715a486f21b4d775376190064aade",
        "804b0f643b22fe06bd3949568fdb1b95",
        1406801980,
    ),
    ("\ud83d", "6b76501217695ea7cee5cd8282ccc6bf", "961a861526c3df3926c3df3926c3df39", 4255291927),
    (
        '\x00\x1f\x7f"\\',
        "6144ade74e061c673ad9984a03511f71",
        "038fbdb3e828e382f30f0a6ff30f0a6f",
        2822611711,
    ),
]


@pytest.mark.parametrize(("text", "fpjs", "thumbmark", "clientjs"), HASH_VECTORS)
def test_hashes_match_the_javascript_implementations(
    text: str, fpjs: str, thumbmark: str, clientjs: int
) -> None:
    assert murmur3_x64_128_hex(text) == fpjs
    assert murmur3_x86_128_le_hex(text) == thumbmark
    assert murmur3_x86_32_latin1(text, 256) == clientjs


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (0, "0"),
        (-0.0, "0"),
        (1.5, "1.5"),
        (100.0, "100"),
        (1e16, "10000000000000000"),
        (1e21, "1e+21"),
        (123456789012345680000.0, "123456789012345680000"),
        (1e-6, "0.000001"),
        (1e-7, "1e-7"),
        (1.5e-7, "1.5e-7"),
        (0.1 + 0.2, "0.30000000000000004"),
        (124.04347527516074, "124.04347527516074"),
        (5e-324, "5e-324"),
        (math.nan, "NaN"),
        (-math.inf, "-Infinity"),
    ],
)
def test_number_to_string_follows_ecmascript(value: float, expected: str) -> None:
    assert js_number_to_string(value) == expected


def test_json_stringify_matches_javascript() -> None:
    value = {"b": 1, "2": True, "a": [UNDEFINED, None, math.nan], "u": UNDEFINED, "1": "x"}
    assert json_stringify(value) == '{"1":"x","2":true,"b":1,"a":[null,null,null]}'
    assert json_stringify(UNDEFINED) is None
    assert json_stringify("\x00\n\ud800\u2028é") == '"\\u0000\\n\\ud800\u2028é"'
    assert json_stringify(TypedArray("Float32Array", [1, 0.5])) == '{"0":1,"1":0.5}'


def test_default_sort_compares_utf16_strings() -> None:
    assert js_sort([1920, 1080]) == [1080, 1920]
    assert js_sort([800, 1280]) == [1280, 800]
    assert js_sort([10, 9, 100, 1]) == [1, 10, 100, 9]
    assert js_sort(["b", "\uffff", "\U0001f603", "a", UNDEFINED]) == [
        "a",
        "b",
        "\U0001f603",
        "\uffff",
        UNDEFINED,
    ]


def test_conversions() -> None:
    assert js_string([1, None, UNDEFINED, "x"]) == "1,,,x"
    assert js_string(TypedArray("Int32Array", [16384, 16384])) == "16384,16384"
    assert js_parse_int(8.9) == 8
    assert js_parse_int("0x1A") == 26
    # parseInt of any length is a double (inf past the range); int() refuses 4300+ digits.
    assert js_parse_int("9" * 5000) == math.inf
    assert js_parse_int("0x" + "f" * 300) == math.inf
    assert js_parse_int("1" + "0" * 30) == 1e30
    assert math.isnan(js_parse_int(UNDEFINED))
    assert js_parse_float("1.5e3px") == 1500
    assert math.isnan(js_parse_float(None))
    assert js_math_round(-0.5) == 0 and math.copysign(1, js_math_round(-0.5)) == -1
    assert js_math_round(2.5) == 3
    assert js_math_round(0.49999999999999994) == 0


def test_tagged_values_decode() -> None:
    raw = {"n": {"$js": "number", "v": "-0"}, "t": {"$js": "Float32Array", "v": [1, "NaN"]}}
    decoded = decode_js(raw)
    assert math.copysign(1, decoded["n"]) == -1
    assert isinstance(decoded["t"], TypedArray) and math.isnan(decoded["t"][1])
    assert decode_js({"$js": "undefined"}) is UNDEFINED
    assert decode_js({"$js": "object", "v": "WebGLBuffer"}) == "[object WebGLBuffer]"


NOT_RAW_TAGS: dict[str, Any] = {
    "error": {"$js": "error", "name": "TypeError", "message": "x"},
    "error, bare": {"$js": "error"},
    "unknown tag": {"$js": "bogus", "v": 1},
    "tag not a string": {"$js": 5},
    "tag null": {"$js": None},
    "number, not special": {"$js": "number", "v": "many"},
    "number, a JSON number": {"$js": "number", "v": 5},
    "number, no value": {"$js": "number"},
    "object, no name": {"$js": "object"},
    "object, name not a string": {"$js": "object", "v": {"a": 1}},
    "typed array, not a list": {"$js": "Float32Array", "v": "1,2"},
    "typed array, no value": {"$js": "Uint8Array"},
    "typed array of tags": {"$js": "Float32Array", "v": [{"$js": "undefined"}]},
    "typed array of strings": {"$js": "Float32Array", "v": ["1"]},
    "typed array of booleans": {"$js": "Uint8Array", "v": [True]},
    "typed array of nulls": {"$js": "Uint8Array", "v": [None]},
}


@pytest.mark.parametrize("case", NOT_RAW_TAGS)
def test_an_object_with_a_js_member_that_is_no_raw_tag_is_refused(case: str) -> None:
    # W9 contract, section 1.2: a raw object never uses $js as a member name otherwise.
    tag = NOT_RAW_TAGS[case]
    for value in (tag, [tag], {"inside": tag}, {"inside": [{"deeper": tag}]}):
        with pytest.raises(ValueError):
            decode_js(value)


def test_the_error_tag_is_written_in_reports_and_never_read_from_raw() -> None:
    # cross-payload-path-4: decode_js used to turn this tag into a JsError, so a client could
    # put one where no library code would have it.
    tag = encode_js(JsError("TypeError", "x"))
    assert tag == {"$js": "error", "name": "TypeError", "message": "x"}
    assert canonical_json(tag)
    with pytest.raises(ValueError):
        decode_js(tag)


def test_a_long_run_of_digits_is_a_key_like_any_other() -> None:
    # adapters-w9-4: a client chooses the keys of a raw object, and int() refuses a run of more
    # than 4300 digits. An array index has at most ten, so a longer key is never converted.
    # Orders checked against Object.keys and JSON.stringify in Node 24.
    digits = "9" * 5000
    assert not is_integer_key(digits)
    assert is_integer_key("4294967294") and not is_integer_key("4294967295")
    assert not is_integer_key("10000000000") and not is_integer_key("01")
    obj = {digits: 1, "b": 2, "10": 3, "9": 4, "4294967294": 5, "4294967295": 6, "01": 7}
    assert js_own_keys(obj) == ["9", "10", "4294967294", digits, "b", "4294967295", "01"]
    assert json_stringify({digits: 1, "2": 0}) == '{"2":0,"' + digits + '":1}'


def test_thumbmarkjs_writes_a_typed_array_as_an_index_object() -> None:
    # A typed array is not Array.isArray, so stableStringify takes Object.keys(node).sort():
    # index keys in string order. Expected strings from ThumbmarkJS 1.13.0's stableStringify.ts
    # in Node 24.
    nan, inf = math.nan, math.inf
    assert stable_stringify(TypedArray("Float32Array", [1.5, nan, -0.0])) == (
        '{"0":1.5,"1":null,"2":0}'
    )
    assert stable_stringify(TypedArray("Float32Array", [float(i) for i in range(12)])) == (
        '{"0":0,"1":1,"10":10,"11":11,"2":2,"3":3,"4":4,"5":5,"6":6,"7":7,"8":8,"9":9}'
    )
    assert stable_stringify(TypedArray("Float32Array", [])) == "{}"
    assert stable_stringify(TypedArray("Float64Array", [inf, -inf])) == '{"0":null,"1":null}'
    nested = {"b": [TypedArray("Float64Array", [0.1])], "a": TypedArray("Uint8Array", [255, 0])}
    assert stable_stringify(nested) == '{"a":{"0":255,"1":0},"b":[{"0":0.1}]}'


def test_thumbmarkjs_has_no_form_for_an_error_object() -> None:
    # Its own enumerable properties differ by engine, so the port refuses to guess; the adapter
    # turns the refusal into a gap (test_adapters_malformed.py).
    for value in (JsError("TypeError", "x"), {"a": [JsError("TypeError")]}):
        with pytest.raises(TypeError):
            stable_stringify(value)


HIGH, LOW = 0xD83D, 0xDE00


@pytest.mark.parametrize(
    "units", [[HIGH], [0x61, LOW, 0x62], [LOW, HIGH]], ids=["high", "low", "reversed"]
)
def test_ill_formed_strings_travel_as_code_units(units: list[int]) -> None:
    tag = {"$js": "string", "v": units}
    text = "".join(chr(unit) for unit in units)
    assert decode_js(tag) == text
    assert encode_js(text) == tag  # canonical JSON and digests see the tag itself
    assert canonical_json(encode_js(text)) == json.dumps(tag, separators=(",", ":"))


def test_well_formed_strings_stay_plain() -> None:
    emoji = chr(0x1F600)
    assert decode_js({"$js": "string", "v": [HIGH, LOW]}) == emoji
    assert encode_js(chr(HIGH) + chr(LOW)) == emoji  # a pair kept as two code points
    assert encode_js("plain") == "plain"
    lone = decode_js({"$js": "string", "v": [0x61, HIGH]})
    assert json_stringify(lone) == '"a' + chr(92) + 'ud83d"'  # as JSON.stringify writes it
    for bad in ([0x10000], [True], "ab"):
        with pytest.raises(ValueError):
            decode_js({"$js": "string", "v": bad})


def test_gap_text_escapes_lone_surrogates() -> None:
    backslash = chr(92)
    assert escape_lone_surrogates("a" + chr(HIGH)) == "a" + backslash + "ud83d"
    assert escape_lone_surrogates(chr(LOW) + chr(HIGH)) == backslash + "ude00" + backslash + "ud83d"
    assert escape_lone_surrogates(chr(HIGH) + chr(LOW)) == chr(0x1F600)  # a pair is joined
    assert escape_lone_surrogates("C:" + backslash + "x") == "C:" + backslash + "x"
    gap = Missing("render.canvas2d", "blob-missing", chr(HIGH), component="canvas")
    assert gap.field == backslash + "ud83d"
    assert canonical_json(gap.to_dict())  # the text is I-JSON


def test_gap_text_is_cut_to_the_report_limits() -> None:
    # evidence-bundle.md: a string longer than 256 characters, or than the member's maxLength
    # (detail: 200), keeps one character less and ends in U+2026. Characters are code points.
    ellipsis, backslash = chr(0x2026), chr(92)
    at = Missing("s.x", "r" * DETAIL_MAX, "f" * TEXT_MAX, "c" * TEXT_MAX)
    assert (at.reason, at.field, at.component) == ("r" * DETAIL_MAX, "f" * TEXT_MAX, "c" * TEXT_MAX)
    over = Missing("s.x", "r" * (DETAIL_MAX + 1), "f" * 6000, "c" * (TEXT_MAX + 1))
    assert over.reason == "r" * (DETAIL_MAX - 1) + ellipsis
    assert over.field == "f" * (TEXT_MAX - 1) + ellipsis
    assert over.component == "c" * (TEXT_MAX - 1) + ellipsis
    astral = Missing("s.x", "r", chr(0x1F600) * 300)  # one code point each
    assert astral.field == chr(0x1F600) * (TEXT_MAX - 1) + ellipsis
    lone = Missing("s.x", "r", chr(0xD800) * 100)  # escaped first, six characters each
    assert lone.field == (backslash + "ud800") * 42 + backslash + "ud" + ellipsis


def test_trim_and_substring_count_like_javascript() -> None:
    assert js_trim(chr(0xFEFF) + " a\t" + chr(0x2029)) == "a"
    assert js_trim(chr(0x85) + "a" + chr(0x1C)) == chr(0x85) + "a" + chr(0x1C)  # not whitespace
    emoji = chr(0x1F600)
    assert js_length("a" + emoji) == 3
    assert js_substring("a" + emoji, 0, 2) == "a" + chr(HIGH)
    assert js_substring("abc", 2, 0) == "ab"  # the bounds swap
    assert js_substring("abc", -1, 99) == "abc"


# -- adapters-w9-7: the string scans are regular expressions ------------------------------------

BACKSLASH = chr(92)
_ESCAPES = {
    0x08: BACKSLASH + "b",
    0x09: BACKSLASH + "t",
    0x0A: BACKSLASH + "n",
    0x0C: BACKSLASH + "f",
    0x0D: BACKSLASH + "r",
    0x22: BACKSLASH + '"',
    0x5C: BACKSLASH + BACKSLASH,
}
ALPHABET = [
    *'a "',
    BACKSLASH,
    *map(chr, (0x00, 0x08, 0x09, 0x0A, 0x0C, 0x0D, 0x1F, 0x7F, 0xE9, 0xD55C, 0x2028, 0x2029)),
    *map(chr, (0xFEFF, 0xD83D, 0xDE00, 0xDBFF, 0xDC00, 0x1F600)),
]


def _surrogate(char: str) -> bool:
    return 0xD800 <= ord(char) <= 0xDFFF


def _joined(text: str) -> str:
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


def _quoted(text: str) -> str:
    """QuoteJSONString (ECMA-262 25.5.2.3) one code point at a time, as json_quote was written."""
    out = ['"']
    for char in _joined(text):
        code = ord(char)
        if code in _ESCAPES:
            out.append(_ESCAPES[code])
        elif code < 0x20 or _surrogate(char):
            out.append(f"{BACKSLASH}u{code:04x}")
        else:
            out.append(char)
    return "".join(out) + '"'


@pytest.mark.parametrize("seed", range(4))
def test_string_scans_match_a_loop_over_code_points(seed: int) -> None:
    # These run over whole client strings, a few MiB at most, so they are regular expressions
    # (adapters-w9-7). A loop over code points, as they were written before, is the reference.
    rng = random.Random(seed)
    for _ in range(2000):
        text = "".join(rng.choice(ALPHABET) for _ in range(rng.randrange(12)))
        joined = _joined(text)
        lone = any(_surrogate(char) for char in joined)
        assert json_quote(text) == _quoted(text)
        assert combine_surrogates(text) == joined
        assert escape_lone_surrogates(text) == "".join(
            f"{BACKSLASH}u{ord(char):04x}" if _surrogate(char) else char for char in joined
        )
        replaced = "".join(chr(0xFFFD) if _surrogate(char) else char for char in joined)
        assert utf8_like_text_encoder(text) == replaced.encode("utf-8")
        data = joined.encode("utf-16-be", "surrogatepass")
        units = [int.from_bytes(data[i : i + 2], "big") for i in range(0, len(data), 2)]
        assert encode_js(text) == ({"$js": "string", "v": units} if lone else joined)
        if any(_surrogate(char) for char in text):
            with pytest.raises(ValueError, match="unpaired surrogate"):
                canonical_json(text)
        else:
            assert canonical_json(text) == _quoted(text)


def test_digest_and_js_are_reserved_member_names() -> None:
    # #49 (53e6920): an object never uses $digest as a member name but for the digest form.
    digest = {"$digest": "0" * 32, "bytes": 300}
    for raw in (digest, {"a": digest}, [1, [digest]], {"$js": "undefined", "$digest": "x"}):
        with pytest.raises(ValueError, match="reserved for the digest form"):
            decode_js(raw)
    for built in ({"$digest": 1}, {"$js": "undefined"}, {"a": [{"$digest": 1}]}):
        with pytest.raises(ValueError, match="would pass for a tag"):
            encode_js(built)
    plain = {"digest": 1, "a": ["$digest", "$js"]}  # the names as strings are fine
    assert decode_js(plain) == plain
    assert encode_js(plain) == plain
