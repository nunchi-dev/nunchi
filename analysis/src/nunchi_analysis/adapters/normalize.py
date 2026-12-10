"""W5's canonical JSON and digests for the adapters, and the few helpers the B and C models need.

Plan §5.2 gives normalization to track W5, whose ``nunchi_analysis.canonical``
(nunchi-dev/nunchi#7) is the one implementation of ``canonical-json-v1`` and of
``digest(domain, value)``, the first 16 bytes of
``SHA-256(domain || 0x00 || canonical_bytes(value))``.
This module re-exports them, so that every adapter takes normalization from one place; until #7
was on ``main`` it held copies that gave the same output.

Canonical JSON accepts JSON values only. Raw values that JSON cannot carry (``NaN``,
``undefined``, typed arrays) are first turned into their tagged form with
``jsvalue.encode_js``.
"""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Iterable, Mapping
from typing import Any

from nunchi_analysis.adapters.jsvalue import js_sort
from nunchi_analysis.canonical import (
    CANONICAL_JSON,
    canonical_bytes,
    canonical_json,
    digest,
    digest_bytes,
    format_number,
)

__all__ = [
    "CANONICAL_JSON",
    "canonical_bytes",
    "canonical_json",
    "canonical_object",
    "digest",
    "digest_bytes",
    "format_number",
    "header_values",
    "network_prefix",
    "strip_versions",
]


_VERSION = re.compile(r"[0-9]+(?:[._][0-9]+)*")  # \d would depend on Python's Unicode version


def canonical_object(members: Mapping[str, bytes]) -> bytes:
    """The canonical JSON of an object, from the canonical JSON of its members."""
    return b"{%s}" % b",".join(
        b"%s:%s" % (canonical_bytes(name), members[name]) for name in js_sort(members)
    )


def strip_versions(user_agent: str) -> str:
    """The user agent with every version number replaced by ``#``.

    A browser or OS change alters the result; a browser update does not, including iOS updates,
    whose user agents write the OS version with underscores (``CPU iPhone OS 17_4_1``). Used by
    the C model's "full user-agent change" class.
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
