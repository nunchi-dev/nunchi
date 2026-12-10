"""Canonical JSON: the exact byte form that every Nunchi digest is computed over.

The form is RFC 8785 (JSON Canonicalization Scheme), the one ``envDigest`` already uses
(docs/specs/dedup.md) and the one every JSON file of an evidence bundle is written in, so values
hashed by the SDK, the Go server, the reproducibility tools and this package agree byte for byte
(shared vectors: ``schemas/examples/canonical-json.vectors.json``):

- object keys sorted by UTF-16 code units (JavaScript's default sort order);
- no insignificant whitespace;
- arrays in their original order;
- numbers in the shortest round-trip form produced by ECMAScript ``Number#toString``
  (``1`` not ``1.0``, ``1e-7`` not ``1e-07``, ``1e+21`` not ``1e21``);
- strings escaped exactly as ``JSON.stringify`` escapes them.

Every JSON number is a double, so an integer beyond 2**53 means the nearest double, as
``JSON.parse`` reads it (``123456789012345678901`` becomes ``123456789012345680000``); only
integers beyond the range of a double are rejected. The text is I-JSON (RFC 7493): a string or
member name with an unpaired surrogate is rejected. Non-finite numbers have no JSON form and are
rejected, and so are values that are not JSON (sets, bytes, arbitrary objects): callers must decide
on an order or an encoding first.
"""

from __future__ import annotations

import hashlib
import itertools
import math
import re
from collections.abc import Iterator, Mapping
from decimal import Decimal
from typing import Any, Final

__all__ = [
    "CANONICAL_JSON",
    "canonical_bytes",
    "canonical_fits",
    "canonical_json",
    "digest",
    "format_number",
    "sha256_hex",
]

CANONICAL_JSON: Final = "canonical-json-v1"
"""Algorithm id of this serialization. Changing its output requires a new id."""

_MAX_SAFE_INTEGER: Final = 2**53

_ESCAPES: Final = {
    '"': '\\"',
    "\\": "\\\\",
    "\b": "\\b",
    "\f": "\\f",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
}
# Characters JSON.stringify escapes: quote, backslash and C0 controls.
_NEEDS_ESCAPE: Final = re.compile(r'["\\\x00-\x1f]')


def _escape(match: re.Match[str]) -> str:
    char = match.group(0)
    return _ESCAPES.get(char) or f"\\u{ord(char):04x}"


_SURROGATE: Final = re.compile("[" + chr(0xD800) + "-" + chr(0xDFFF) + "]")
"""Python's json decoder joins valid surrogate pairs, so a surrogate left in a str is unpaired."""


def _encode_string(text: str) -> str:
    unpaired = _SURROGATE.search(text)
    if unpaired is not None:
        code = ord(unpaired.group(0))
        raise ValueError(f"unpaired surrogate U+{code:04X}: canonical JSON is I-JSON (RFC 7493)")
    return '"' + _NEEDS_ESCAPE.sub(_escape, text) + '"'


def format_number(value: int | float) -> str:
    """Format a number as ECMAScript ``Number#toString`` (and so ``JSON.stringify``) does.

    Numbers are IEEE-754 doubles, as in ECMAScript and RFC 8785: the shortest digits that
    round-trip, laid out with the ECMAScript rules for fixed and exponential notation. ``-0.0``
    becomes ``0``. Integers up to 2**53 are written as is; a larger one means the nearest double
    (ties to even), as every JSON number is a double; one beyond the range of a double is a
    ``ValueError``.
    """
    if isinstance(value, bool):
        raise TypeError("booleans are not numbers in canonical JSON")
    if isinstance(value, int):
        if -_MAX_SAFE_INTEGER <= value <= _MAX_SAFE_INTEGER:
            return str(value)
        try:
            value = float(value)  # the nearest double, ties to even
        except OverflowError as error:
            raise ValueError(f"integer {value} is beyond the range of a double") from error
    if not isinstance(value, float):
        raise TypeError(f"unsupported number type {type(value).__name__}")
    if not math.isfinite(value):
        raise ValueError(f"non-finite number {value!r} has no JSON form")
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    # repr() yields the shortest round-trip digits; Decimal splits them into digits and exponent.
    _, digit_tuple, exponent = Decimal(repr(abs(value))).as_tuple()
    assert isinstance(exponent, int)
    all_digits = "".join(map(str, digit_tuple))
    digits = all_digits.rstrip("0")
    exponent += len(all_digits) - len(digits)
    k = len(digits)  # number of significant digits
    n = exponent + k  # value = 0.d1 d2 ... dk * 10**n
    if k <= n <= 21:
        body = digits + "0" * (n - k)
    elif 0 < n <= 21:
        body = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        body = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
        body = f"{mantissa}e{'+' if e >= 0 else '-'}{abs(e)}"
    return sign + body


def _utf16_key(key: str) -> bytes:
    return key.encode("utf-16-be", "surrogatepass")


def _encode(value: Any, out: list[str]) -> None:
    if value is None:
        out.append("null")
    elif value is True:
        out.append("true")
    elif value is False:
        out.append("false")
    elif isinstance(value, str):
        out.append(_encode_string(value))
    elif isinstance(value, (int, float)):
        out.append(format_number(value))
    elif isinstance(value, Mapping):
        keys = list(value)
        for key in keys:
            if not isinstance(key, str):
                raise TypeError(f"object keys must be strings, got {type(key).__name__}")
        out.append("{")
        for index, key in enumerate(sorted(keys, key=_utf16_key)):
            if index:
                out.append(",")
            out.append(_encode_string(key))
            out.append(":")
            _encode(value[key], out)
        out.append("}")
    elif isinstance(value, (list, tuple)):
        out.append("[")
        for index, item in enumerate(value):
            if index:
                out.append(",")
            _encode(item, out)
        out.append("]")
    else:
        raise TypeError(f"{type(value).__name__} is not a JSON value")


def canonical_json(value: Any) -> str:
    """Serialize a JSON value (dict, list, tuple, str, int, float, bool, None) canonically."""
    out: list[str] = []
    _encode(value, out)
    return "".join(out)


def canonical_bytes(value: Any) -> bytes:
    """UTF-8 bytes of :func:`canonical_json`."""
    return canonical_json(value).encode("utf-8")


def _scalar_size(value: Any) -> int:
    if type(value) is int and -_MAX_SAFE_INTEGER <= value <= _MAX_SAFE_INTEGER:
        return len(str(value))
    try:
        return len(canonical_bytes(value))
    except (TypeError, ValueError):  # no canonical form: what writes the value reports it
        return len(value) if isinstance(value, str) else 0


def canonical_fits(value: Any, limit: int) -> bool:
    """Whether ``canonical_bytes(value)`` holds at most ``limit`` bytes. It counts them without
    writing them and stops at the first one over, so a value of any size costs time in
    ``limit``."""
    size = 0
    stack: list[Iterator[Any]] = [iter((value,))]
    while stack:
        for item in stack[-1]:
            members: Iterator[Any] | None = None
            if isinstance(item, Mapping):
                size += 2 * len(item) + 1 if item else 2  # braces, colons and commas
                members = itertools.chain.from_iterable(item.items())
            elif isinstance(item, (list, tuple)):
                size += len(item) + 1 if item else 2  # brackets and commas
                members = iter(item)
            elif isinstance(item, str) and len(item) > limit:
                return False
            else:
                size += _scalar_size(item)
            if size > limit:
                return False
            if members is not None:
                stack.append(members)
                break
        else:
            stack.pop()
    return True


def sha256_hex(data: bytes) -> str:
    """Lowercase hex SHA-256 of ``data``."""
    return hashlib.sha256(data).hexdigest()


def digest(domain: str, value: Any, *, size: int = 16) -> str:
    """Domain-separated digest of a JSON value: lowercase hex of the first ``size`` bytes of
    ``SHA-256(UTF-8(domain) || 0x00 || canonical_bytes(value))``.

    ``domain`` is the algorithm id that produced the value (for example ``signal-hash-v1``), so
    equal inputs hashed by different algorithms never collide. The default 16 bytes (128 bits)
    keeps identifiers compact while making accidental collisions negligible.
    """
    if "\x00" in domain:
        raise ValueError("domain must not contain NUL")
    if not 1 <= size <= 32:
        raise ValueError("size must be between 1 and 32 bytes")
    hasher = hashlib.sha256(domain.encode("utf-8"))
    hasher.update(b"\x00")
    hasher.update(canonical_bytes(value))
    return hasher.hexdigest()[: size * 2]
