"""Matching profiles: the attributes visitor linking compares, extracted from raw evidence."""

from __future__ import annotations

import ipaddress
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from types import MappingProxyType
from typing import Any, Final

from nunchi_analysis.canonical import digest
from nunchi_analysis.derive import compute_derivation
from nunchi_analysis.evidence import Evidence
from nunchi_analysis.layers import cpu_architecture, signal_hash
from nunchi_analysis.normalize import (
    UA_PARSE_V2,
    detected_fonts,
    normalize_result,
    parse_user_agent,
    webgl_identity,
)

__all__ = ["PROFILE", "MatchProfile", "ip_prefix", "profile_from_evidence"]

PROFILE: Final = "match-profile-v1"

_NO_JSON: Final = (TypeError, ValueError, OverflowError)
"""What a value without a canonical JSON form raises, such as an integer past the range of a
double: evidence read from a bundle holds none, evidence in memory may."""


def ip_prefix(address: str | None) -> str | None:
    """``/24`` network of an IPv4 address, also in IPv6 form (``::ffff:198.51.100.7``), and
    ``/48`` of an IPv6 address."""
    if not address:
        return None
    try:
        parsed = ipaddress.ip_address(address.strip("[]"))
    except ValueError:
        return None
    if parsed.version == 6 and parsed.ipv4_mapped is not None:
        parsed = parsed.ipv4_mapped  # else every such address would share ::/48
    bits = 24 if parsed.version == 4 else 48
    return str(ipaddress.ip_network(f"{parsed}/{bits}", strict=False))


@dataclass(frozen=True, slots=True)
class MatchProfile:
    """One observation as the matcher sees it.

    ``attributes`` maps attribute names (analysis/docs/matching.md) to comparable values: strings,
    numbers, tuples or frozensets; ``None`` means unknown. ``stored_id`` is the first-party
    identifier the server read from the request, if any.
    """

    attributes: Mapping[str, Any] = field(default_factory=dict, hash=False)
    stored_id: str | None = None
    observed_at: datetime | None = None
    private_mode: bool = False

    def __post_init__(self) -> None:
        if self.observed_at is not None and self.observed_at.tzinfo is None:
            raise ValueError("observed_at must be timezone-aware")
        object.__setattr__(
            self,
            "attributes",
            MappingProxyType({k: v for k, v in self.attributes.items() if v is not None}),
        )

    def get(self, name: str) -> Any:
        return self.attributes.get(name)


def _raw(evidence: Evidence, signal_id: str) -> Mapping[str, Any]:
    raw = evidence.raw(signal_id)
    return raw if isinstance(raw, Mapping) else {}


def _int(raw: Mapping[str, Any], name: str) -> int | None:
    value = raw.get(name)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, int):
        return value
    return int(value) if value.is_integer() else None


def _side(screen: Mapping[str, Any], pick: Any) -> int | None:
    """Long (``max``) or short (``min``) side of the screen: Android reports width and height in
    the current orientation, so a rotated revisit must compare alike."""
    width, height = _int(screen, "width"), _int(screen, "height")
    return pick(width, height) if width is not None and height is not None else None


def _number(raw: Mapping[str, Any], name: str) -> float | None:
    value = raw.get(name)
    return None if isinstance(value, bool) or not isinstance(value, (int, float)) else value


def _text(raw: Mapping[str, Any], name: str) -> str | None:
    value = raw.get(name)
    return value if isinstance(value, str) and value else None


def _strings(value: Any) -> frozenset[str] | None:
    if not isinstance(value, list):
        return None
    return frozenset(item for item in value if isinstance(item, str))


def _plugin_names(value: Any) -> frozenset[str] | None:
    """Names of ``navigator.plugins``: strings, or ``{name, …}`` objects (env.navigator v2)."""
    if not isinstance(value, list):
        return None
    return frozenset(
        name
        for item in value
        if isinstance(name := item.get("name") if isinstance(item, Mapping) else item, str)
    )


def _l1(evidence: Evidence, signal_id: str, algo: str) -> str | None:
    """L1 hash of the signal under normalizer ``algo``, which the profile's version fixes: hashes
    of two normalizers never agree."""
    record = evidence.primary(signal_id)
    try:
        norm = normalize_result(record, algo=algo) if record is not None else None
        if norm is None:
            return None
        return signal_hash("signal-hash-v1", signal_id, norm.v, norm.algo, norm.hashed)
    except _NO_JSON:
        return None


def _digest_of(value: Any, domain: str) -> str | None:
    """Digest of a non-empty object or array; ``None`` otherwise, so an empty or malformed value is
    no evidence (every browser that reports ``{}`` would agree on it)."""
    if not isinstance(value, (Mapping, list)) or not value:
        return None
    try:
        return digest(domain, value)
    except _NO_JSON:
        return None


def _header(evidence: Evidence, name: str) -> str | None:
    """First request header ``name`` (lower case): ``{name, value}`` objects or pairs."""
    headers = _raw(evidence, "net.http.headers").get("headers")
    if not isinstance(headers, list):
        return None
    for entry in headers:
        if isinstance(entry, Mapping):
            key, value = entry.get("name"), entry.get("value")
        elif isinstance(entry, list) and len(entry) == 2:
            key, value = entry
        else:
            continue
        if isinstance(key, str) and key.lower() == name:
            return value if isinstance(value, str) else None
    return None


def _canvas_noise(evidence: Evidence) -> str | None:
    """``canvas-noise-v1`` verdict of the canvas record the profile's ``canvas`` hashes."""
    record = evidence.primary("render.canvas2d")
    try:
        verdict = compute_derivation("canvas-noise-v1", record) if record is not None else None
    except _NO_JSON:
        return None
    return verdict if isinstance(verdict, str) else None


def _fonts(evidence: Evidence) -> frozenset[str] | None:
    detected = detected_fonts(evidence.raw("render.fonts"))
    return frozenset(detected) if detected is not None else None


def profile_from_evidence(
    evidence: Evidence,
    *,
    stored_id: str | None = None,
    observed_at: datetime | None = None,
) -> MatchProfile:
    """Matching attributes of one session (``match-profile-v1``)."""
    navigator = _raw(evidence, "env.navigator")
    screen = _raw(evidence, "env.screen")
    hardware = _raw(evidence, "env.hardware")
    webgl_raw = evidence.raw("render.webgl-params")
    webgl = webgl_raw if isinstance(webgl_raw, Mapping) else {}  # the WebGL 1 context
    ip = _text(_raw(evidence, "net.ip.intel"), "ip")
    ua = parse_user_agent(_text(navigator, "userAgent"), UA_PARSE_V2)
    voices = evidence.raw("audio.speech-voices")
    voice_ids = None
    if isinstance(voices, Mapping) and isinstance(voices.get("voices"), list):
        voice_ids = frozenset(
            name
            for v in voices["voices"]
            if isinstance(v, Mapping) and isinstance(name := v.get("voiceURI", v.get("name")), str)
        )
    languages = navigator.get("languages")
    attributes: dict[str, Any] = {
        # identity and network context
        "ipPrefix": ip_prefix(ip),
        "ja4": evidence.network.get("ja4"),
        # hard attributes (plan §5.5 step 3)
        "os": ua.os,
        "browser": ua.browser,
        "browserVersion": ua.browser_version,
        "cpuArch": cpu_architecture(evidence.raw("engine.math")),
        "colorDepth": _int(screen, "colorDepth"),
        "pixelDepth": _int(screen, "pixelDepth"),
        "hardwareConcurrency": _int(hardware, "hardwareConcurrency"),
        "deviceMemory": _number(hardware, "deviceMemory"),
        "maxTouchPoints": _int(hardware, "maxTouchPoints"),
        "screenLong": _side(screen, max),
        "screenShort": _side(screen, min),
        "webglRenderer": webgl_identity(webgl_raw).renderer,
        # IP-sensitive attributes (step 5)
        "canvas": _l1(evidence, "render.canvas2d", "norm-render.canvas2d-v1"),
        "fonts": _fonts(evidence),
        "shaderPrecision": _digest_of(webgl.get("shaderPrecisions"), PROFILE),
        # soft attributes (step 7)
        "timeZone": _text(_raw(evidence, "env.intl"), "timeZone"),
        "languages": tuple(languages) if isinstance(languages, list) else None,
        "acceptLanguage": _header(evidence, "accept-language"),
        "webglExtensions": _strings(webgl.get("extensions")),
        "webglParameters": _digest_of(webgl.get("parameters"), PROFILE),
        "math": _digest_of(_raw(evidence, "engine.math").get("results"), PROFILE),
        "audio": _l1(evidence, "audio.offline.compressor", "norm-audio.offline.compressor-v1"),
        "voices": voice_ids,
        "plugins": _plugin_names(navigator.get("plugins")),
        "availWidth": _int(screen, "availWidth"),
        # volatile attributes (step 4): kept for audits, never scored
        "availHeight": _int(screen, "availHeight"),
        "availTop": _int(screen, "availTop"),
        "outerWidth": _int(screen, "outerWidth"),
        "outerHeight": _int(screen, "outerHeight"),
        "screenX": _int(screen, "screenX"),
        "userAgent": _text(navigator, "userAgent"),
        # consistency inputs for flags (step 11)
        "platform": _text(navigator, "platform"),
        # whether a defense altered the canvas readout (step 9)
        "canvasNoise": _canvas_noise(evidence),
    }
    # No collector estimates private mode yet (env.privacy-traces reports Brave only), so evidence
    # gives False unless a later collector version adds `privateMode`.
    private = _raw(evidence, "env.privacy-traces").get("privateMode") is True
    return MatchProfile(
        attributes=attributes, stored_id=stored_id, observed_at=observed_at, private_mode=private
    )
