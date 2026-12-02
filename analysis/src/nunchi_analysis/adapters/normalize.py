"""Temporary normalization helpers for the B and C adapters.

Plan §5.2 gives normalization to track W5, which will publish it as an ``nunchi_analysis`` API.
Until that API is on ``main``, the few normalizations the adapters need live here and nowhere
else, so that switching to W5's functions is a one-module change. Fidelity-A adapters do not use
this module: they reproduce each library's own processing.

W5's pull request (nunchi-dev/nunchi#7) proposes ``nunchi_analysis.canonical.canonical_json``
and ``nunchi_analysis.normalize.parse_user_agent``; once it is merged, ``canonical_json`` and
``strip_versions`` below should delegate to them (the B and C model values then change once,
which their ids make visible).
"""

from __future__ import annotations

import ipaddress
import json
import math
import re
from collections.abc import Iterable, Mapping
from typing import Any

from nunchi_analysis.adapters.jsvalue import UNDEFINED, TypedArray

__all__ = ["canonical_json", "header_values", "network_prefix", "strip_versions"]

_VERSION = re.compile(r"\d+(?:\.\d+)*")


def canonical_json(value: Any) -> str:
    """Canonical JSON for hashing: sorted keys, no spaces, JavaScript specials tagged.

    Integral floats are written as integers so that ``8`` and ``8.0`` hash alike; ``NaN``, the
    infinities, ``-0``, ``undefined`` and typed arrays use the raw-record tagged form.
    """
    return json.dumps(_canonical(value), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _canonical(value: Any) -> Any:
    if value is UNDEFINED:
        return {"$js": "undefined"}
    if isinstance(value, float):
        if math.isnan(value):
            return {"$js": "number", "v": "NaN"}
        if math.isinf(value):
            return {"$js": "number", "v": "Infinity" if value > 0 else "-Infinity"}
        if value == 0 and math.copysign(1, value) < 0:
            return {"$js": "number", "v": "-0"}
        return int(value) if value.is_integer() and abs(value) < 2**53 else value
    if isinstance(value, TypedArray):
        return {"$js": value.kind, "v": [_canonical(v) for v in value]}
    if isinstance(value, Mapping):
        return {str(k): _canonical(v) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [_canonical(v) for v in value]
    return value


def strip_versions(user_agent: str) -> str:
    """The user agent with every version number replaced by ``#``.

    A browser or OS change alters the result; a browser update does not.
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
