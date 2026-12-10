"""Fingerprint Pro visitor-matching behaviour as observed in WWW 2026 (fidelity C).

Luo, Ritter, Savage and Voelker ("Understanding Server-side Commercial Fingerprinting", WWW 2026,
§4 and Tables 3-6) bought a Fingerprint Pro plan and changed one browser attribute at a time.
This module encodes what they observed, so that Nunchi's matching engine (plan §5.5) can be
compared with a commercial service's behaviour:

1. **Cookie first.** While the vendor cookie survives, every attribute change is ignored; a
   browser, OS or IP change only adds the tampering flag.
2. **IP /24.** A new address inside the same /24 behaves like the same address.
3. **Attribute classes** (Table 3): some changes never matter, some only once the IP leaves the
   /24, some create a new visitor in normal mode but not in private mode, colorDepth and
   hardwareConcurrency always do, and UA/platform/oscpu/vendor or language changes add the
   tampering or bot flag.
4. **Private mode** is detected and makes matching lenient.

The model predicts "same visitor or not" and the flags. It never computes, guesses or decodes a
real Fingerprint Pro identifier (fidelity D); model visitor ids are local labels.
"""

from __future__ import annotations

import ipaddress
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any

from nunchi_analysis.adapters.base import (
    Adapter,
    AdapterResult,
    Fidelity,
    Missing,
    Requirement,
    Target,
)
from nunchi_analysis.adapters.evidence import (
    MALFORMED_ERRORS,
    MissingInput,
    RawEvidence,
    Reader,
    failed_reason,
    supported_version,
    webgl_params_context,
)
from nunchi_analysis.adapters.jsvalue import UNDEFINED, encode_js
from nunchi_analysis.adapters.normalize import (
    canonical_bytes,
    canonical_object,
    digest_bytes,
    header_values,
    network_prefix,
    strip_versions,
)

__all__ = [
    "ATTRIBUTE_CLASSES",
    "AttributeClass",
    "Decision",
    "FingerprintProMatching",
    "MatchingSession",
    "Observation",
    "decide",
    "observe",
]

NAV, HW, SCREEN, MATH = "env.navigator", "env.hardware", "env.screen", "engine.math"
WEBGL, CANVAS, FONTS = "render.webgl-params", "render.canvas2d", "render.fonts"
AUDIO, PRIVACY = "audio.offline.compressor", "env.privacy-traces"
HEADERS, IP, COOKIE = "net.http.headers", "net.ip.intel", "storage.persistence-audit"

SOURCE = "Luo, Ritter, Savage, Voelker, WWW 2026, Table 3 and section 4"
MODEL_ID = "fingerprint-pro-matching-v1"


class AttributeClass(StrEnum):
    """Outcome classes of the single-attribute experiment (WWW 2026, Table 3)."""

    IGNORED = "ignored"
    """Same visitor under every condition."""
    STRICT_OUTSIDE_SUBNET = "strict-outside-subnet"
    """New visitor only when the IP is outside the previous /24."""
    STRICT_UNLESS_PRIVATE = "strict-unless-private"
    """New visitor in normal mode, same visitor in private mode."""
    ALWAYS_NEW = "always-new"
    """New visitor under every condition."""
    TAMPERING = "tampering"
    """New visitor and the tampering flag."""
    BOT = "bot"
    """New visitor and the bot flag."""


# Attribute name -> class, with the raw source each attribute is read from.
ATTRIBUTE_CLASSES: dict[str, AttributeClass] = {
    "uaVersion": AttributeClass.IGNORED,
    "screenResolution": AttributeClass.IGNORED,
    "doNotTrack": AttributeClass.IGNORED,
    "plugins": AttributeClass.IGNORED,
    "webglContextParameters": AttributeClass.IGNORED,
    "audioContext": AttributeClass.IGNORED,
    "fontPreferences": AttributeClass.IGNORED,
    "deviceMemory": AttributeClass.IGNORED,
    "fonts": AttributeClass.STRICT_OUTSIDE_SUBNET,
    "canvas": AttributeClass.STRICT_OUTSIDE_SUBNET,
    "webglShaderPrecision": AttributeClass.STRICT_OUTSIDE_SUBNET,
    "acceptHeader": AttributeClass.STRICT_UNLESS_PRIVATE,
    "webglRendererVendor": AttributeClass.STRICT_UNLESS_PRIVATE,
    "webglExtensions": AttributeClass.STRICT_UNLESS_PRIVATE,
    "webglContextAttributes": AttributeClass.STRICT_UNLESS_PRIVATE,
    "webglUnmasked": AttributeClass.STRICT_UNLESS_PRIVATE,
    "math": AttributeClass.STRICT_UNLESS_PRIVATE,
    "colorDepth": AttributeClass.ALWAYS_NEW,
    "hardwareConcurrency": AttributeClass.ALWAYS_NEW,
    "browserFamily": AttributeClass.TAMPERING,
    "platform": AttributeClass.TAMPERING,
    "oscpu": AttributeClass.TAMPERING,
    "vendor": AttributeClass.TAMPERING,
    "contentLanguage": AttributeClass.BOT,
}


@dataclass(frozen=True)
class Observation:
    """One visit as the model sees it."""

    attributes: Mapping[str, Any]
    ip: str | None = None
    cookie: str | None = None
    private_mode: bool | None = False
    """The private-browsing verdict; ``None`` when no detector decided, which the policy treats
    like normal mode (no leniency)."""
    canonical: bytes | None = field(default=None, repr=False, compare=False)
    """The canonical JSON of ``attributes``, when :func:`observe` wrote it."""

    def subnet(self) -> ipaddress.IPv4Network | ipaddress.IPv6Network | None:
        """The /24 (IPv4) or /48 (IPv6, an assumption: the paper only tested IPv4)."""
        return network_prefix(self.ip)


@dataclass(frozen=True)
class Decision:
    """Whether the current visit gets the previous visit's visitor id, and the flags raised."""

    same_visitor: bool
    reason: str
    flags: frozenset[str] = field(default_factory=frozenset)
    changed: tuple[str, ...] = ()


def decide(previous: Observation, current: Observation) -> Decision:
    """Apply the observed Fingerprint Pro policy to a pair of visits."""
    changed = tuple(
        name
        for name, cls in ATTRIBUTE_CLASSES.items()
        if cls is not AttributeClass.IGNORED
        and previous.attributes.get(name) != current.attributes.get(name)
    )
    classes = {ATTRIBUTE_CLASSES[name] for name in changed}
    flags = set()
    if AttributeClass.TAMPERING in classes:
        flags.add("tampering")
    if AttributeClass.BOT in classes:
        flags.add("bot")
    if current.cookie is not None and current.cookie == previous.cookie:
        return Decision(True, "cookie", frozenset(flags), changed)
    if flags:
        return Decision(False, "flagged-change", frozenset(flags), changed)
    if AttributeClass.ALWAYS_NEW in classes:
        return Decision(False, "always-new-attribute", frozenset(), changed)
    if current.private_mode is True:  # an unknown verdict (None) gets no leniency
        return Decision(True, "private-mode-lenient", frozenset(), changed)
    if AttributeClass.STRICT_UNLESS_PRIVATE in classes:
        return Decision(False, "normal-mode-attribute", frozenset(), changed)
    same_subnet = previous.subnet() is not None and previous.subnet() == current.subnet()
    if AttributeClass.STRICT_OUTSIDE_SUBNET in classes and not same_subnet:
        return Decision(False, "outside-subnet-attribute", frozenset(), changed)
    return Decision(True, "attributes-match", frozenset(), changed)


# ── raw evidence -> observation ─────────────────────────────────────────────────────────────


def _header(r: Reader, name: str) -> list[str]:
    return header_values(r.get(HEADERS, "headers"), name)


def _first_party_id(r: Reader) -> str:
    """The first-party ID that cookie-first matching needs, as the server saw it.

    The server issues the ``nunchi_vid`` cookie (HttpOnly) only to visitors who opt into the
    research contribution, for at most the retention period, and writes ``firstPartyId`` in a
    server-context record when a request carries it. Only the server can vouch for that cookie:
    the SDK's own audit record has no such field, so a ``firstPartyId`` in any other context is
    ignored. Without a server value the gap is ``not-issued`` (the default); a failed server
    record keeps its reason, and so does a signal that was skipped and has no record.
    """
    records = r.evidence.records(COOKIE)
    server = [record for record in records if record.ctx == "server"]
    for record in server:
        if record.ok and supported_version(record) and isinstance(record.raw, Mapping):
            value = record.raw.get("firstPartyId")
            if isinstance(value, str) and value:
                return value
    if server and not any(record.ok for record in server):
        raise MissingInput([r.missing(COOKIE, failed_reason(server[-1].err_name))])
    if server and not any(supported_version(record) for record in server):
        raise MissingInput([r.missing(COOKIE, f"raw-version:{server[-1].v}")])
    status = r.status(COOKIE)
    if not records and status.startswith("skipped:"):
        raise MissingInput([r.missing(COOKIE, status)])
    raise MissingInput([r.missing(COOKIE, "not-issued", "firstPartyId")])


def _webgl(read: Callable[[Reader], Any]) -> Callable[[Reader], Any]:
    """``read`` of render.webgl-params, or ``undefined`` when the browser created no WebGL
    context: a known state of the browser, observed like a feature it lacks (adapters-w9-5).
    """
    return lambda r: UNDEFINED if webgl_params_context(r) is None else read(r)


def observe(evidence: RawEvidence) -> tuple[Observation, tuple[Missing, ...]]:
    """Extract the model's view of one visit, and what was missing for it."""
    missing: list[Missing] = []
    cache: dict[str, Any] = {}
    canonical: dict[str, bytes] = {}

    def take(name: str, read: Any, *, attribute: bool = True) -> Any:
        """``read``'s value. A fingerprint attribute the browser lacks is observed as
        ``undefined``; every other gap is recorded as missing."""
        reader = Reader(evidence, component=name, cache=cache)
        value = None
        try:
            found = read(reader)
            canonical[name] = reader.canonical(found)
            return found
        except MissingInput as gap:
            if attribute and gap.unsupported():
                value = UNDEFINED
            else:
                missing.extend(gap.missing)
        except MALFORMED_ERRORS as error:
            missing.append(reader.malformed(error))
        canonical[name] = reader.canonical(value)
        return value

    attributes = {
        "uaVersion": take("uaVersion", lambda r: r.get(NAV, "userAgent")),
        "browserFamily": take("browserFamily", lambda r: strip_versions(r.get(NAV, "userAgent"))),
        "screenResolution": take("screenResolution", lambda r: r.fields(SCREEN, "width", "height")),
        "doNotTrack": take("doNotTrack", lambda r: r.get(NAV, "doNotTrack")),
        "plugins": take("plugins", lambda r: r.get(NAV, "plugins")),
        "webglContextParameters": take(
            "webglContextParameters", _webgl(lambda r: r.get(WEBGL, "parameters"))
        ),
        "webglShaderPrecision": take(
            "webglShaderPrecision", _webgl(lambda r: r.get(WEBGL, "shaderPrecisions"))
        ),
        "webglRendererVendor": take(
            "webglRendererVendor", _webgl(lambda r: r.fields(WEBGL, "renderer", "vendor"))
        ),
        "webglUnmasked": take(
            "webglUnmasked", _webgl(lambda r: r.fields(WEBGL, "unmaskedRenderer", "unmaskedVendor"))
        ),
        "webglExtensions": take("webglExtensions", _webgl(lambda r: r.get(WEBGL, "extensions"))),
        "webglContextAttributes": take(
            "webglContextAttributes", _webgl(lambda r: r.get(WEBGL, "contextAttributes"))
        ),
        "math": take("math", lambda r: r.get(MATH, "results")),
        "fonts": take("fonts", lambda r: r.get(FONTS, "probeSets", "fpjs-52")),
        "fontPreferences": take("fontPreferences", lambda r: r.get(FONTS, "preferences", "fpjs")),
        "canvas": take("canvas", lambda r: r.get(CANVAS, "variants")),
        "audioContext": take("audioContext", lambda r: r.get(AUDIO, "sumAbs")),
        "deviceMemory": take("deviceMemory", lambda r: r.get(HW, "deviceMemory")),
        "colorDepth": take("colorDepth", lambda r: r.get(SCREEN, "colorDepth")),
        "hardwareConcurrency": take(
            "hardwareConcurrency", lambda r: r.get(HW, "hardwareConcurrency")
        ),
        "platform": take("platform", lambda r: r.get(NAV, "platform")),
        "oscpu": take("oscpu", lambda r: r.get(NAV, "oscpu")),
        "vendor": take("vendor", lambda r: r.get(NAV, "vendor")),
        "acceptHeader": take("acceptHeader", lambda r: _header(r, "accept")),
        "contentLanguage": take("contentLanguage", lambda r: _header(r, "accept-language")),
    }  # fmt: skip
    written = canonical_object({name: canonical[name] for name in attributes})
    ip = take("ip", lambda r: r.get(IP, "ip"), attribute=False)
    cookie = take("cookie", _first_party_id, attribute=False)
    private = take("privateMode", lambda r: r.get(PRIVACY, "privateMode"), attribute=False)
    # privateMode null means no detector decided (the SDK leaves the verdict to one): unknown,
    # which is neither a gap nor a reason for leniency.
    private_mode = private if isinstance(private, bool) else None
    return Observation(attributes, ip, cookie, private_mode, written), tuple(missing)


# ── adapter and session ─────────────────────────────────────────────────────────────────────


@dataclass
class _Visitor:
    id: str
    last: Observation


class MatchingSession:
    """A visitor store that applies :func:`decide` to a stream of visits (most recent first)."""

    def __init__(self) -> None:
        self.visitors: list[_Visitor] = []

    def visit(self, observation: Observation) -> tuple[str, Decision | None]:
        for visitor in reversed(self.visitors):
            decision = decide(visitor.last, observation)
            if decision.same_visitor:
                visitor.last = observation
                return visitor.id, decision
        data = observation.canonical
        if data is None:
            data = canonical_bytes(encode_js(dict(observation.attributes)))
        label = digest_bytes(MODEL_ID, data, size=8)
        visitor = _Visitor(id=f"model-{label}", last=observation)
        self.visitors.append(visitor)
        return visitor.id, None


class FingerprintProMatching(Adapter):
    """Fingerprint Pro matching policy model. ``compute`` is a first visit in an empty store."""

    id = MODEL_ID
    target = Target(
        service="Fingerprint Pro (matching-policy model)",
        version="WWW 2026 observations (2025 experiments)",
        license=None,
        source="https://www.sysnet.ucsd.edu/~voelker/pubs/server-fp-www26.pdf",
        homepage="https://fingerprint.com",
    )
    fidelity = Fidelity.MATCHING_POLICY
    requires = (
        Requirement(NAV, ("userAgent", "doNotTrack", "plugins", "platform", "oscpu", "vendor")),
        Requirement(SCREEN, ("width", "height", "colorDepth")),
        Requirement(HW, ("deviceMemory", "hardwareConcurrency")),
        Requirement(WEBGL, ("contextType", "parameters", "shaderPrecisions", "renderer", "vendor",
                            "unmaskedRenderer", "unmaskedVendor", "extensions",
                            "contextAttributes")),
        Requirement(MATH, ("results",)),
        Requirement(FONTS, ("probeSets.fpjs-52", "preferences.fpjs")),
        Requirement(CANVAS, ("variants",)),
        Requirement(AUDIO, ("sumAbs",)),
        Requirement(HEADERS, ("headers",)),
        Requirement(IP, ("ip",)),
        Requirement(COOKIE, ("firstPartyId",)),
        Requirement(PRIVACY, ("privateMode",)),
    )  # fmt: skip
    notes = (
        "behaviour model of observed matching, not a real vendor ID",
        f"source: {SOURCE}",
    )

    def compute(self, evidence: RawEvidence) -> AdapterResult:
        observation, gaps = observe(evidence)
        visitor_id, missing = self.derive(lambda: MatchingSession().visit(observation)[0], gaps)
        components = {
            "attributes": dict(observation.attributes),
            "ip": observation.ip,
            "cookie": observation.cookie,
            "privateMode": observation.private_mode,
        }
        known = {} if observation.canonical is None else {"attributes": observation.canonical}
        return self._result(visitor_id, components, missing, canonical=known)
