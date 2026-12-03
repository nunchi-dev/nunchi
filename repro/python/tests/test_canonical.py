import hashlib
import json
import math
from pathlib import Path

import pytest

import nunchi_repro.canonical as canonical_module
from nunchi_repro.canonical import CanonicalError, canonical_json, format_number, sha256_hex

REPO_ROOT = Path(__file__).resolve().parents[3]


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        # Expected strings are what ECMAScript's Number#toString returns.
        (0, "0"),
        (-0.0, "0"),
        (1, "1"),
        (1.0, "1"),
        (-1.5, "-1.5"),
        (0.1, "0.1"),
        (124.04347527516074, "124.04347527516074"),
        (1e21, "1e+21"),
        (1e20, "100000000000000000000"),
        (123456789012345680000.0, "123456789012345680000"),
        (1e-6, "0.000001"),
        (1e-7, "1e-7"),
        (1.5e-7, "1.5e-7"),
        (5e-324, "5e-324"),
        (1.7976931348623157e308, "1.7976931348623157e+308"),
        (2**53, "9007199254740992"),
        (2**60, "1152921504606847000"),
        (0.000123, "0.000123"),
        (1.25e25, "1.25e+25"),
    ],
)
def test_numbers_follow_ecmascript(value: float, expected: str) -> None:
    assert format_number(value) == expected


def test_unrepresentable_numbers_are_rejected() -> None:
    for value in (math.nan, math.inf, -math.inf):
        with pytest.raises(CanonicalError):
            format_number(value)
    with pytest.raises(CanonicalError):
        format_number(10**400)
    with pytest.raises(CanonicalError):
        format_number(True)


def test_large_integers_round_to_the_nearest_double() -> None:
    # JSON.parse reads these as doubles; Python's json module keeps them as exact ints.
    assert format_number(2**53 + 1) == "9007199254740992"  # ties to even
    assert format_number(123456789012345680000) == "123456789012345680000"
    assert format_number(-(10**21)) == "-1e+21"


def test_strings_are_escaped_like_json_stringify() -> None:
    backslash, quote = chr(92), chr(34)
    combining, separator, emoji = chr(0x301), chr(0x2028), chr(0x1F600)
    text = f"q{quote} b{backslash} n{chr(10)} t{chr(9)} z{chr(0)} e{combining} {separator} {emoji}"
    expected = (
        f"{quote}q{backslash}{quote} b{backslash}{backslash} n{backslash}n t{backslash}t "
        f"z{backslash}u0000 e{combining} {separator} {emoji}{quote}"
    )
    assert canonical_json(text) == expected


def test_unpaired_surrogates_are_not_i_json() -> None:
    # json.loads keeps escaped surrogates that do not form a pair; bundles must be I-JSON.
    for value in (chr(0xD800), {chr(0xDC00): 1}, [chr(0xDC00) + chr(0xD800)], chr(0xD83D) + "A"):
        with pytest.raises(CanonicalError, match="unpaired surrogate"):
            canonical_json(value)


def test_keys_sort_by_utf16_code_units() -> None:
    # U+FF61 sorts after U+1F600 in UTF-16 (0xD83D < 0xFF61) but before it by code point.
    halfwidth, emoji = chr(0xFF61), chr(0x1F600)
    value = {halfwidth: 1, emoji: 2, "b": 3, "a": {"z": None, "y": [True, False]}}
    expected = '{"a":{"y":[true,false],"z":null},"b":3,"' + emoji + '":2,"' + halfwidth + '":1}'
    assert canonical_json(value) == expected


def test_array_index_names_sort_as_strings() -> None:
    # JSON.stringify writes such names first and in numeric order (0, 9, 10, 3379, 7936, 34076),
    # whatever order they were inserted in; the canonical order compares them as strings.
    value = {"9": 4, "10": 3, "7936": "VENDOR", "34076": 1, "3379": 2, "0": 5, "01": 6}
    assert canonical_json(value) == '{"0":5,"01":6,"10":3,"3379":2,"34076":1,"7936":"VENDOR","9":4}'


def test_unsupported_values_are_rejected() -> None:
    for value in ({1, 2}, b"bytes", {1: "int key"}):
        with pytest.raises(CanonicalError):
            canonical_json(value)


def test_env_digest_of_the_schema_example_matches() -> None:
    examples = REPO_ROOT / "schemas" / "examples"
    request = json.loads((examples / "plan-request.example.json").read_text(encoding="utf-8"))
    assert sha256_hex(request["env"]) == request["envDigest"]
    expected = hashlib.sha256(canonical_json(request["env"]).encode("utf-8")).hexdigest()
    assert expected == request["envDigest"]


VECTORS = REPO_ROOT / "schemas" / "examples" / "canonical-json.vectors.json"


@pytest.mark.skipif(not VECTORS.is_file(), reason="shared vectors come with the contract change")
def test_shared_contract_vectors() -> None:
    # The same file is checked by scripts/validate-registry.mjs (JavaScript), the Go replay
    # harness and the analysis package.
    document = json.loads(VECTORS.read_text(encoding="utf-8"))
    assert document["vectors"]
    for vector in document["vectors"]:
        # A vector holds an input value, or a JSON text to parse first.
        value = json.loads(vector["json"]) if "json" in vector else vector["input"]
        assert canonical_json(value) == vector["canonical"], vector["name"]
        if "sha256" in vector:
            assert sha256_hex(value) == vector["sha256"], vector["name"]
    for entry in document.get("invalid", ()):
        # Not I-JSON: no canonical form.
        with pytest.raises(CanonicalError):
            canonical_json(json.loads(entry["json"]))


def test_only_characters_that_need_escaping_leave_the_fast_path() -> None:
    # A string with none of them is written in one piece: one value may be 16 MiB, and the
    # character-by-character path takes seconds for that.
    special = [chr(code) for code in range(0x20)] + ['"', "\\", "\ud800", "\udfff"]
    for char in special:
        assert canonical_module._SPECIAL.search(f"a{char}b"), repr(char)
    plain = "".join(chr(code) for code in range(0x20, 0xD800) if chr(code) not in '"\\')
    plain += "\ue000\uffff\U0001f600"
    assert canonical_module._SPECIAL.search(plain) is None
    assert canonical_json(plain) == f'"{plain}"'

    class Unread(str):
        def __iter__(self):
            raise AssertionError("written character by character")

    assert canonical_json(Unread(plain)) == f'"{plain}"'
