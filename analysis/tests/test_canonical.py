import hashlib
import json
from pathlib import Path

import pytest

from nunchi_analysis.canonical import (
    canonical_bytes,
    canonical_json,
    digest,
    format_number,
    sha256_hex,
)

EXAMPLES = Path(__file__).resolve().parents[2] / "schemas" / "examples"

# Expected strings are what ECMAScript JSON.stringify produces (checked against Node.js 24 on
# about 270,000 random doubles while writing this module).
NUMBER_VECTORS = [
    (0.0, "0"),
    (-0.0, "0"),
    (1.0, "1"),
    (-1.5, "-1.5"),
    (0.1, "0.1"),
    (1e-6, "0.000001"),
    (1e-7, "1e-7"),
    (1.5e-7, "1.5e-7"),
    (0.000001234, "0.000001234"),
    (123.456, "123.456"),
    (124.04347527516074, "124.04347527516074"),
    (1e20, "100000000000000000000"),
    (1e21, "1e+21"),
    (123456789012345680000.0, "123456789012345680000"),
    (2.0**53, "9007199254740992"),
    (5e-324, "5e-324"),
    (1.7976931348623157e308, "1.7976931348623157e+308"),
    (2 / 3, "0.6666666666666666"),
    (1.0000000000000002, "1.0000000000000002"),
    (100, "100"),
    (-7, "-7"),
    (2**60, "1152921504606847000"),
    (-(2**60), "-1152921504606847000"),
    # Integers beyond 2**53 mean the nearest double (the #32 vectors).
    (2**53 + 1, "9007199254740992"),
    (123456789012345678901, "123456789012345680000"),
    (123456789012345680000, "123456789012345680000"),
    (-18446744073709551616, "-18446744073709552000"),
    (1.25e25, "1.25e+25"),
    (0.000123, "0.000123"),
]


@pytest.mark.parametrize(("value", "expected"), NUMBER_VECTORS)
def test_numbers_follow_ecmascript(value: float, expected: str) -> None:
    assert format_number(value) == expected


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_non_finite_numbers_are_rejected(value: float) -> None:
    with pytest.raises(ValueError, match="non-finite"):
        canonical_json({"x": value})


def test_integers_beyond_the_double_range_are_rejected() -> None:
    with pytest.raises(ValueError, match="beyond the range"):
        format_number(10**400)
    with pytest.raises(ValueError, match="beyond the range"):
        canonical_json({"x": -(10**309)})


def test_booleans_and_null_are_not_numbers() -> None:
    assert canonical_json([True, False, None, 1]) == "[true,false,null,1]"
    with pytest.raises(TypeError):
        format_number(True)


def test_objects_sort_keys_by_utf16_code_units() -> None:
    # JavaScript sorts U+1F600 (surrogates D83D DE00) before U+FFFF; code points would not.
    emoji, last_bmp = chr(0x1F600), chr(0xFFFF)
    value = {last_bmp: 1, emoji: 2, "b": 3, "a": 4, "B": 5, "": 6}
    expected = '{"":6,"B":5,"a":4,"b":3,"' + emoji + '":2,"' + last_bmp + '":1}'
    assert canonical_json(value) == expected


def test_strings_are_escaped_like_json_stringify() -> None:
    backslash, quote = chr(92), chr(34)
    assert canonical_json(quote + backslash) == quote + backslash + quote + backslash * 2 + quote
    controls = chr(8) + chr(12) + chr(10) + chr(13) + chr(9)
    short_escapes = "".join(backslash + letter for letter in "bfnrt")
    assert canonical_json(controls) == quote + short_escapes + quote
    assert (
        canonical_json(chr(0) + chr(31) + chr(127))
        == quote + backslash + "u0000" + backslash + "u001f" + chr(127) + quote
    )
    unescaped = chr(0x2028) + "/" + chr(0xE9) + chr(0x1F600)
    assert canonical_json(unescaped) == quote + unescaped + quote


@pytest.mark.parametrize(
    "value",
    [
        chr(0xD800),
        {chr(0xDC00): 1},
        [chr(0xDC00) + chr(0xD800)],
        chr(0xD83D) + "A",
    ],
)
def test_unpaired_surrogates_are_rejected(value: object) -> None:
    with pytest.raises(ValueError, match="unpaired surrogate"):
        canonical_json(value)


def test_layout_has_no_whitespace_and_keeps_array_order() -> None:
    assert canonical_json({"b": [3, 1, 2], "a": {"y": 1.0, "x": "z"}}) == (
        '{"a":{"x":"z","y":1},"b":[3,1,2]}'
    )
    assert canonical_json((1, (2,))) == "[1,[2]]"


@pytest.mark.parametrize("value", [{1: "x"}, {"s": {1, 2}}, b"bytes", object()])
def test_non_json_values_are_rejected(value: object) -> None:
    with pytest.raises(TypeError):
        canonical_json(value)


def test_env_digest_example_uses_this_canonical_form() -> None:
    request = json.loads((EXAMPLES / "plan-request.example.json").read_text(encoding="utf-8"))
    assert sha256_hex(canonical_bytes(request["env"])) == request["envDigest"]


def test_digest_is_domain_separated_and_truncated() -> None:
    value = {"a": 1}
    full = hashlib.sha256(b"algo-v1\x00" + canonical_bytes(value)).hexdigest()
    assert digest("algo-v1", value) == full[:32]
    assert digest("algo-v1", value, size=32) == full
    assert digest("algo-v2", value) != digest("algo-v1", value)
    assert digest("algo-v1", {"a": 1.0}) == digest("algo-v1", value)
    with pytest.raises(ValueError):
        digest("bad\x00domain", value)
    with pytest.raises(ValueError):
        digest("algo-v1", value, size=33)


SHARED_VECTORS = EXAMPLES / "canonical-json.vectors.json"


def test_shared_canonical_json_vectors() -> None:
    """The vectors the SDK, the Go server and the reproducibility tools check too (#32)."""
    if not SHARED_VECTORS.exists():
        pytest.skip("schemas/examples/canonical-json.vectors.json is not on this branch yet")
    data = json.loads(SHARED_VECTORS.read_text(encoding="utf-8"))
    for vector in data["vectors"]:
        value = vector["input"] if "input" in vector else json.loads(vector["json"])
        assert canonical_json(value) == vector["canonical"], vector["name"]
        if "sha256" in vector:
            assert sha256_hex(canonical_bytes(value)) == vector["sha256"], vector["name"]
    for vector in data["invalid"]:
        with pytest.raises(ValueError):
            canonical_json(json.loads(vector["json"]))
