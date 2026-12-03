"""Temporary stand-ins for W5's normalization API, and the few helpers the B and C models need.

Plan §5.2 gives normalization to track W5. Its public API (``analysis/docs/api.md`` in
nunchi-dev/nunchi#7) puts canonical JSON and digests in ``nunchi_analysis.canonical``. Until that
module is on ``main``, the functions below reproduce its signatures and output exactly
(``canonical-json-v1``: keys sorted by UTF-16 code units, ECMAScript numbers with integers beyond
2**53 rounded to the nearest double, ``JSON.stringify`` string escapes, and unpaired surrogates
rejected since canonical JSON is I-JSON; ``digest(domain, value)`` = first 16 bytes of
``SHA-256(domain || 0x00 || canonical_bytes(value))``), so that switching to
``from nunchi_analysis.canonical import canonical_json, canonical_bytes, digest`` changes no
value. Every adapter takes normalization from this module only.

Canonical JSON accepts JSON values only. Raw values that JSON cannot carry (``NaN``,
``undefined``, typed arrays) are first turned into their tagged form with
``jsvalue.encode_js``.
"""

from __future__ import annotations

import hashlib
import ipaddress
import math
import re
from collections.abc import Iterable, Mapping
from typing import Any, Final

from nunchi_analysis.adapters.jsvalue import js_number_to_string, json_quote

__all__ = [
    "CANONICAL_JSON",
    "canonical_bytes",
    "canonical_json",
    "digest",
    "format_number",
    "header_values",
    "network_prefix",
    "strip_versions",
]

CANONICAL_JSON: Final = "canonical-json-v1"


_MAX_SAFE_INTEGER: Final = 2**53


def format_number(value: int | float) -> str:
    """ECMAScript ``Number#toString`` for JSON numbers (doubles, as in RFC 8785).

    Integers up to 2**53 are written as is; a larger one means the nearest double (ties to even),
    as every JSON number is a double, and one beyond the range of a double is a ``ValueError``.
    ``-0.0`` becomes ``0``.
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
    return js_number_to_string(value)


def _utf16_key(key: str) -> bytes:
    return key.encode("utf-16-be", "surrogatepass")


_SURROGATE: Final = re.compile("[" + chr(0xD800) + "-" + chr(0xDFFF) + "]")


def _encode_string(text: str) -> str:
    """``JSON.stringify`` escapes, rejecting a surrogate code point: Python's JSON decoder joins
    valid pairs, so one left in a string is unpaired, which I-JSON (RFC 7493) forbids."""
    found = _SURROGATE.search(text)
    if found is not None:
        code = ord(found.group())
        raise ValueError(f"unpaired surrogate U+{code:04X}: canonical JSON is I-JSON")
    return json_quote(text)


def _encode(value: Any, out: list[str]) -> None:
    if value is None:
        out.append("null")
    elif value is True:
        out.append("true")
    elif value is False:
        out.append("false")
    elif isinstance(value, str):
        out.append(_encode_string(value))
    elif isinstance(value, int | float):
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
    elif isinstance(value, list | tuple):
        out.append("[")
        for index, item in enumerate(value):
            if index:
                out.append(",")
            _encode(item, out)
        out.append("]")
    else:
        raise TypeError(f"{type(value).__name__} is not a JSON value")


def canonical_json(value: Any) -> str:
    """Serialize a JSON value canonically (``canonical-json-v1``)."""
    out: list[str] = []
    _encode(value, out)
    return "".join(out)


def canonical_bytes(value: Any) -> bytes:
    """UTF-8 bytes of :func:`canonical_json`."""
    return canonical_json(value).encode("utf-8")


def digest(domain: str, value: Any, *, size: int = 16) -> str:
    """Lowercase hex of the first ``size`` bytes of ``SHA-256(domain || 0x00 || canonical)``.

    ``domain`` is the id of the algorithm that produced ``value`` (an adapter id).
    """
    if "\x00" in domain:
        raise ValueError("domain must not contain NUL")
    if not 1 <= size <= 32:
        raise ValueError("size must be between 1 and 32 bytes")
    hasher = hashlib.sha256(domain.encode("utf-8"))
    hasher.update(b"\x00")
    hasher.update(canonical_bytes(value))
    return hasher.hexdigest()[: size * 2]


_VERSION = re.compile(r"\d+(?:[._]\d+)*")


def strip_versions(user_agent: str) -> str:
    """The user agent with every version number replaced by ``#``.

    A browser or OS change alters the result; a browser update does not, including iOS updates,
    whose user agents write the OS version with underscores (``CPU iPhone OS 17_4_1``). Used by
    the C model's "full user-agent change" class; W5's ``parse_user_agent`` can replace it once
    merged.
    """
    return _VERSION.sub("#", user_agent)


def network_prefix(ip: str | None) -> ipaddress.IPv4Network | ipaddress.IPv6Network | None:
    """The /24 of an IPv4 address, or the /48 of an IPv6 address (``None`` without an address)."""
    if ip is None:
        return None
    address = ipaddress.ip_address(ip)
    prefix = 24 if address.version == 4 else 48
    return ipaddress.ip_network(f"{address}/{prefix}", strict=False)


def header_values(headers: Iterable[Any], name: str) -> list[str]:
    """Every value of one request header, in wire order, matching the name case-insensitively."""
    wanted = name.lower()
    return [value for key, value in headers if str(key).lower() == wanted]
