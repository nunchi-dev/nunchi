"""Canonical JSON (RFC 8785, JSON Canonicalization Scheme).

Nunchi compares and hashes JSON values in one form (``docs/specs/evidence-bundle.md``, "Canonical
JSON"): members sorted by the UTF-16 code units of their names, no insignificant whitespace,
numbers in the shortest round-trip form of ``Number#toString`` and strings escaped the way
``JSON.stringify`` escapes them. It is the form ``envDigest`` is computed over
(``docs/specs/dedup.md``).

The members are written one by one, in sorted order. ``JSON.stringify`` of an ECMAScript object
is not this form in general, not even when the object's keys were inserted in sorted order: it
writes array-index names (``"9"``, ``"10"``) first, in numeric order, where the canonical order is
``"10"``, ``"9"``. The shared vectors in ``schemas/examples/canonical-json.vectors.json`` are what
every implementation is tested against; they include such names.
"""

from __future__ import annotations

import hashlib
import math
import re
from collections.abc import Mapping
from decimal import Decimal
from typing import Any

__all__ = ["CanonicalError", "canonical_bytes", "canonical_json", "format_number", "sha256_hex"]

# Integers above 2**53 are not exactly representable in an IEEE-754 double (JavaScript's Number).
_MAX_SAFE = 2**53

_ESCAPES = {
    0x08: "\\b",
    0x09: "\\t",
    0x0A: "\\n",
    0x0C: "\\f",
    0x0D: "\\r",
    0x22: '\\"',
    0x5C: "\\\\",
}
# What _quote escapes or refuses. A string with none of these is written in one piece: one value
# may be as long as the collect limits allow, 16 MiB.
_SPECIAL = re.compile(r'[\x00-\x1f"\\]|[\ud800-\udfff]')


class CanonicalError(ValueError):
    """Raised for values that have no canonical JSON form (NaN, sets, bytes, ...)."""


def canonical_json(value: Any) -> str:
    """Serialises ``value`` in canonical form."""
    parts: list[str] = []
    _write(value, parts)
    return "".join(parts)


def canonical_bytes(value: Any) -> bytes:
    """UTF-8 bytes of :func:`canonical_json`."""
    return canonical_json(value).encode("utf-8")


def sha256_hex(value: Any) -> str:
    """Lowercase hex SHA-256 of the canonical form of ``value``."""
    return hashlib.sha256(canonical_bytes(value)).hexdigest()


def format_number(value: int | float) -> str:
    """Formats a number like ECMAScript ``Number#toString`` (and therefore ``JSON.stringify``)."""
    if isinstance(value, bool):
        raise CanonicalError("booleans are not numbers")
    if isinstance(value, int):
        if -_MAX_SAFE <= value <= _MAX_SAFE:
            return str(value)
        # JSON numbers are IEEE-754 doubles (RFC 8785): a large integer means the nearest double,
        # which is how ECMAScript reads the "123456789012345680000" it writes for one.
        try:
            return _format_float(float(value))
        except OverflowError as error:
            raise CanonicalError(f"integer {value} is outside the double range") from error
    return _format_float(value)


def _format_float(value: float) -> str:
    if not math.isfinite(value):
        raise CanonicalError(f"{value!r} has no JSON representation")
    if value == 0:
        return "0"  # also for -0, as in ECMAScript
    sign = "-" if value < 0 else ""
    # repr() yields the shortest digit string that round-trips (correctly rounded), which is
    # what ECMAScript requires; only the layout (exponent form, padding) differs.
    _, digit_tuple, exponent = Decimal(repr(abs(value))).as_tuple()
    digits = "".join(map(str, digit_tuple)).lstrip("0")
    stripped = digits.rstrip("0")
    exponent = int(exponent) + (len(digits) - len(stripped))
    digits = stripped
    k = len(digits)
    n = exponent + k  # value = 0.d1...dk * 10^n
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e = n - 1
    mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{sign}{mantissa}e{'+' if e >= 0 else '-'}{abs(e)}"


def _quote(text: str) -> str:
    if _SPECIAL.search(text) is None:
        return f'"{text}"'
    out = ['"']
    for char in text:
        code = ord(char)
        escape = _ESCAPES.get(code)
        if escape is not None:
            out.append(escape)
        elif 0xD800 <= code <= 0xDFFF:
            # A Python str from json.loads holds surrogate pairs as one character, so this is an
            # unpaired surrogate: not I-JSON (RFC 7493), which bundles and ingest require.
            raise CanonicalError(f"unpaired surrogate U+{code:04X} has no canonical form")
        elif code < 0x20:
            out.append(f"\\u{code:04x}")
        else:
            out.append(char)
    out.append('"')
    return "".join(out)


def _utf16_key(key: str) -> bytes:
    # Big-endian UTF-16 compares byte-wise in code-unit order, which is how ECMAScript sorts.
    return key.encode("utf-16-be", "surrogatepass")


def _write(value: Any, out: list[str]) -> None:
    if value is None:
        out.append("null")
    elif value is True:
        out.append("true")
    elif value is False:
        out.append("false")
    elif isinstance(value, int | float):
        out.append(format_number(value))
    elif isinstance(value, str):
        out.append(_quote(value))
    elif isinstance(value, Mapping):
        keys = list(value.keys())
        for key in keys:
            if not isinstance(key, str):
                raise CanonicalError(f"object keys must be strings, got {type(key).__name__}")
        out.append("{")
        for index, key in enumerate(sorted(keys, key=_utf16_key)):
            if index:
                out.append(",")
            out.append(_quote(key))
            out.append(":")
            _write(value[key], out)
        out.append("}")
    elif isinstance(value, list | tuple):
        out.append("[")
        for index, item in enumerate(value):
            if index:
                out.append(",")
            _write(item, out)
        out.append("]")
    else:
        raise CanonicalError(f"{type(value).__name__} has no canonical JSON form")
