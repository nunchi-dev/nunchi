"""Visitor linking v0 (plan §5.5, after Fingerprint Pro's observed behaviour in WWW '26).

``match`` links one observation to a known visitor or declares it new:

1. **Stored identifier first.** A first-party identifier known for a visitor links to it whatever
   else changed; an OS or browser change only raises a ``spoof`` flag.
2. **Blocking.** Candidates seen within the window that share at least two of: IP /24 (/48),
   JA4, WebGL renderer, time zone, screen size (long and short side, so rotation does not count).
3. **Hard rules.** A candidate whose OS, browser, CPU architecture, colour or pixel depth, logical
   cores, device memory, touch points, screen sides or WebGL renderer differs is dropped; so is
   one whose browser version is newer than the observation's (versions only move up).
4. **Volatile attributes** (outer window size, available height and top, screen position, user
   agent version parts) are never scored.
5. **IP context.** Outside the same /24, canvas, fonts and shader precision must match like hard
   attributes. Inside it a difference does not drop the candidate; it lowers the score.
6. **Private mode** (storage cleared, so lenient): only OS, browser, CPU architecture, colour
   depth and logical cores drop a candidate; the candidate must share the IP prefix or the time
   zone; the score covers the hard attributes and the locale (time zone, languages,
   Accept-Language), which private browsing does not change; the decision is at most
   ``probable``.
7. **Score**: ``Σ w·sim`` over the attributes both profiles hold (exact 0/1, Jaccard for sets,
   relative distance for numbers), divided by the weight of the attributes *either* profile
   holds. Evidence only one profile holds counts against the match; it is never neutral. A value
   of the wrong type, and an empty set, is not held.
8. **Coverage.** The attributes both profiles hold must carry at least ``min_coverage`` of the
   policy's weight and ``min_hard_coverage`` of its hard weight; otherwise too little was
   compared to say anything and the candidate is dropped (``coverage``).
9. **Hardware evidence.** A fingerprint links two profiles only when hardware-bound evidence
   agrees: canvas, WebGL renderer and WebGL parameters. None of the three may differ or be held
   by one profile only, and canvas, or renderer and parameters together, must be held by both.
   Canvas counts only when ``canvas-noise-v1`` found the readout unaltered (``none``) on both
   sides; a defense's noise (``per-call``, ``per-site``) on either side holds the link. User
   agent, screen, hardware counts, locale, fonts, audio and voices are shared by the devices of
   one model with one software image, so whatever they score, the result is at most
   ``probable``.
10. **Decision**: ``link`` at score ≥ τ_high with agreeing hardware evidence outside private
    mode; otherwise ``probable`` (a candidate, held for more evidence) at τ_low or more, else
    ``new``, decided on the best-scoring candidate (then the most recently seen, then the
    smaller visitor id). When it is held, the result is ``probable`` with its reasons even if
    a candidate that scores lower could be linked: no one else is linked in its place.
11. **Flags**: ``spoof`` for an OS or browser change under a stored identifier, or a user agent
    that contradicts ``navigator.platform``; ``bot`` when ``Accept-Language`` and
    ``navigator.languages`` disagree on the primary language.
12. **Audit**: method, score, top contributing attributes, why the best candidate was not linked
    (``held``) and the reason each other candidate was dropped (``rejected``).
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from types import MappingProxyType
from typing import Any, Final

from nunchi_analysis.matching.profile import MatchProfile
from nunchi_analysis.normalize import split_version

__all__ = [
    "MATCH_V0",
    "AttributeSpec",
    "Candidate",
    "Contribution",
    "LinkDecision",
    "MatchPolicy",
    "match",
]

ROLES: Final = ("hard", "ip", "soft", "volatile")
_EPOCH: Final = datetime(1970, 1, 1, tzinfo=UTC)
KINDS: Final = ("exact", "set", "numeric", "version")
_NOISY: Final = frozenset({"per-call", "per-site"})
"""``canvas-noise-v1`` verdicts of a readout that a defense altered."""


@dataclass(frozen=True, slots=True)
class AttributeSpec:
    """How one profile attribute is compared: ``kind`` of similarity, ``role`` and weight."""

    name: str
    kind: str
    role: str
    weight: float = 1.0

    def __post_init__(self) -> None:
        if self.kind not in KINDS or self.role not in ROLES:
            raise ValueError(f"bad attribute spec {self}")


@dataclass(frozen=True, slots=True)
class MatchPolicy:
    """All parameters of a matching algorithm version."""

    name: str
    attributes: tuple[AttributeSpec, ...]
    blocking: tuple[str, ...]
    min_blocking: int
    private_hard: frozenset[str]
    private_soft: frozenset[str]
    hardware: tuple[tuple[str, ...], ...]
    """Groups of hardware-bound attributes (step 9): a link needs one group held whole by both
    profiles, and none of their attributes different or held by one profile only."""
    noise: tuple[tuple[str, str], ...]
    """Hardware-bound attributes that a defense may alter, each with the profile attribute that
    holds its noise verdict: such an attribute completes its group only when both verdicts are
    ``none``, and a ``per-call`` or ``per-site`` verdict on either side holds the link."""
    tau_high: float
    tau_low: float
    window_days: int
    min_coverage: float
    min_hard_coverage: float

    def __post_init__(self) -> None:
        scored = {spec.name for spec in self.attributes if spec.role != "volatile"}
        named = {name for group in self.hardware for name in group}
        if not self.hardware or not all(self.hardware) or not named <= scored:
            raise ValueError(f"hardware groups must name scored attributes: {self.hardware}")
        if not {name for name, _ in self.noise} <= named:
            raise ValueError(f"noise verdicts must belong to hardware attributes: {self.noise}")

    def weight(self, role: str | None = None) -> float:
        """Total weight of the scored attributes (every role but volatile), or of one role."""
        return math.fsum(
            spec.weight
            for spec in self.attributes
            if spec.role != "volatile" and (role is None or spec.role == role)
        )


def _spec(name: str, kind: str, role: str, weight: float = 1.0) -> AttributeSpec:
    return AttributeSpec(name, kind, role, weight)


MATCH_V0: Final = MatchPolicy(
    name="match-v0",
    attributes=(
        _spec("os", "exact", "hard"),
        _spec("browser", "exact", "hard"),
        _spec("browserVersion", "version", "hard"),
        _spec("cpuArch", "exact", "hard"),
        _spec("colorDepth", "exact", "hard"),
        _spec("pixelDepth", "exact", "hard"),
        _spec("hardwareConcurrency", "exact", "hard"),
        _spec("deviceMemory", "exact", "hard"),
        _spec("maxTouchPoints", "exact", "hard"),
        _spec("screenLong", "exact", "hard"),
        _spec("screenShort", "exact", "hard"),
        _spec("webglRenderer", "exact", "hard"),
        _spec("canvas", "exact", "ip", 2.0),
        _spec("fonts", "set", "ip", 2.0),
        _spec("shaderPrecision", "exact", "ip"),
        _spec("timeZone", "exact", "soft", 2.0),
        _spec("languages", "exact", "soft", 2.0),
        _spec("acceptLanguage", "exact", "soft"),
        _spec("webglExtensions", "set", "soft"),
        _spec("webglParameters", "exact", "soft"),
        _spec("math", "exact", "soft"),
        _spec("audio", "exact", "soft"),
        _spec("voices", "set", "soft", 1.5),
        _spec("plugins", "set", "soft", 0.5),
        _spec("availWidth", "numeric", "soft", 0.5),
        _spec("availHeight", "numeric", "volatile"),
        _spec("availTop", "numeric", "volatile"),
        _spec("outerWidth", "numeric", "volatile"),
        _spec("outerHeight", "numeric", "volatile"),
        _spec("screenX", "numeric", "volatile"),
        _spec("userAgent", "exact", "volatile"),
    ),
    blocking=("ipPrefix", "ja4", "webglRenderer", "timeZone", "screen"),
    min_blocking=2,
    private_hard=frozenset({"os", "browser", "cpuArch", "colorDepth", "hardwareConcurrency"}),
    private_soft=frozenset({"timeZone", "languages", "acceptLanguage"}),
    hardware=(("canvas",), ("webglRenderer", "webglParameters")),
    noise=(("canvas", "canvasNoise"),),
    tau_high=0.85,
    tau_low=0.65,
    window_days=30,
    min_coverage=0.5,
    min_hard_coverage=0.75,
)


@dataclass(frozen=True, slots=True)
class Candidate:
    """A known visitor: id, latest profile, last activity and first-party identifiers."""

    visitor_id: str
    profile: MatchProfile
    last_seen: datetime | None = None
    stored_ids: frozenset[str] = frozenset()

    def __post_init__(self) -> None:
        if self.last_seen is not None and self.last_seen.tzinfo is None:
            raise ValueError("last_seen must be timezone-aware")


@dataclass(frozen=True, slots=True)
class Contribution:
    attribute: str
    weight: float
    similarity: float

    def as_dict(self) -> dict[str, Any]:
        return {"attribute": self.attribute, "similarity": self.similarity, "weight": self.weight}


@dataclass(frozen=True, slots=True)
class LinkDecision:
    """Outcome of one ``match`` call, with everything a link audit needs."""

    algo: str
    decision: str
    visitor_id: str | None
    method: str | None
    score: float | None
    contributions: tuple[Contribution, ...] = ()
    candidates: int = 0
    rejected: Mapping[str, str] = field(default_factory=dict, hash=False)
    flags: tuple[str, ...] = ()
    held: tuple[str, ...] = ()
    """Why the best scored candidate was not linked: ``hardware-differs:<attribute>`` and
    ``hardware-one-sided:<attribute>`` for hardware-bound evidence that differs or that one
    profile only holds, ``hardware-noise:<attribute>`` when a defense altered its readout,
    ``hardware-unverified:<attribute>`` when it agrees but its noise verdict is unknown and no
    other group is held, ``hardware-absent`` when neither canvas nor the WebGL pair is held by
    both, ``private-mode``, and ``score`` below τ_high. Empty for a link, and when no candidate was
    scored (``rejected`` gives the reason each was dropped)."""

    def __post_init__(self) -> None:
        object.__setattr__(self, "rejected", MappingProxyType(dict(sorted(self.rejected.items()))))

    def top_features(self, count: int = 5) -> tuple[Contribution, ...]:
        """Attributes that contributed most to the score (weight times similarity)."""
        ranked = sorted(self.contributions, key=lambda c: (-c.weight * c.similarity, c.attribute))
        return tuple(ranked[:count])

    def as_dict(self) -> dict[str, Any]:
        return {
            "algo": self.algo,
            "candidates": self.candidates,
            "decision": self.decision,
            "flags": list(self.flags),
            "held": list(self.held),
            "method": self.method,
            "rejected": dict(self.rejected),
            "score": self.score,
            "topFeatures": [c.as_dict() for c in self.top_features()],
            "visitorId": self.visitor_id,
        }


def _major(version: Any) -> int | None:
    """Major version of one to six ASCII digits (``split_version``), else ``None``."""
    return split_version(version)[0] if isinstance(version, str) else None


def _comparable(kind: str, value: Any) -> bool:
    """Whether ``value`` has the type ``kind`` compares: a profile built by a caller, or stored
    long ago, may hold anything, and a value of another type counts as missing."""
    if kind == "set":
        if not isinstance(value, (frozenset, set, list, tuple)):
            return False
        try:
            frozenset(value)
        except TypeError:  # an unhashable member, such as a list
            return False
        return True
    if kind == "numeric":
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return False
        try:
            return math.isfinite(float(value))
        except OverflowError:  # an integer beyond the range of a double
            return False
    if kind == "version":
        return isinstance(value, str)
    return isinstance(value, (str, int, float, tuple))


def _similarity(kind: str, left: Any, right: Any) -> float:
    if kind == "set":
        a, b = frozenset(left), frozenset(right)
        both = len(a & b)  # this walks the smaller set, where a | b copies a client's large one
        either = len(a) + len(b) - both
        return both / either if either else 1.0
    if kind == "numeric":
        x, y = float(left), float(right)
        scale = max(abs(x), abs(y))
        return 1.0 if scale == 0 else max(0.0, 1 - abs(x - y) / scale)
    if kind == "version":
        return 1.0 if left == right else 0.95
    return 1.0 if left == right else 0.0


def _blocking_keys(profile: MatchProfile) -> dict[str, Any]:
    keys = {name: profile.get(name) for name in ("ipPrefix", "ja4", "webglRenderer", "timeZone")}
    long, short = profile.get("screenLong"), profile.get("screenShort")
    keys["screen"] = (long, short) if long is not None and short is not None else None
    return keys


def _primary_language(tags: Sequence[str]) -> str | None:
    for tag in tags:
        base = tag.strip().split(";")[0].split("-")[0]
        if base and base != "*":
            return base.lower() if base.isascii() else base  # as on every Python version
    return None


def _platform_os(platform: str) -> frozenset[str] | None:
    if platform.startswith("Win"):
        return frozenset({"windows"})
    if platform.startswith("Mac"):
        return frozenset({"macos"})
    if platform.startswith("iPad"):
        return frozenset({"ipados"})
    if platform.startswith(("iPhone", "iPod")):
        return frozenset({"ios"})
    if platform.startswith("Linux"):
        return frozenset({"linux", "android", "chromeos"})
    return None


def _own_flags(profile: MatchProfile) -> set[str]:
    flags: set[str] = set()
    platform, claimed_os = profile.get("platform"), profile.get("os")
    if isinstance(platform, str) and isinstance(claimed_os, str):
        families = _platform_os(platform)
        if families is not None and claimed_os not in families:
            flags.add("spoof")
    header, languages = profile.get("acceptLanguage"), profile.get("languages")
    if isinstance(header, str) and isinstance(languages, (list, tuple)) and languages:
        http = _primary_language(header.split(","))
        js = _primary_language([tag for tag in languages if isinstance(tag, str)])
        if http and js and http != js:
            flags.add("bot")
    return flags


@dataclass(frozen=True, slots=True)
class _Assessment:
    """One candidate compared with the observation: what entered the score, the score, and why the
    hardware-bound evidence does not allow a link (empty when it agrees)."""

    contributions: tuple[Contribution, ...]
    score: float
    hardware: tuple[str, ...]


def _value(profile: MatchProfile, spec: AttributeSpec) -> Any:
    """The attribute's value, or ``None`` when the profile holds no comparable one; an empty set
    (no plugins, voices or extensions) is no evidence either."""
    value = profile.get(spec.name)
    if value is None or not _comparable(spec.kind, value):
        return None
    return None if spec.kind == "set" and not value else value


def _verdict(profile: MatchProfile, name: str) -> str | None:
    """A noise verdict the profile holds; anything but a string is unknown."""
    value = profile.get(name)
    return value if isinstance(value, str) else None


def _hardware(
    observation: MatchProfile, candidate: MatchProfile, policy: MatchPolicy
) -> tuple[str, ...]:
    """Why the hardware-bound evidence does not allow a link (step 9), in this order:
    ``hardware-differs:<name>`` for an attribute both profiles hold with different values,
    ``hardware-one-sided:<name>`` for one that only one profile holds, ``hardware-noise:<name>``
    when either noise verdict says a defense altered it; then, when no group is held whole by
    both, ``hardware-unverified:<name>`` for an agreeing attribute without two ``none`` verdicts,
    or else ``hardware-absent``."""
    specs = {spec.name: spec for spec in policy.attributes}
    noise = dict(policy.noise)
    differs: list[str] = []
    one_sided: list[str] = []
    noisy: list[str] = []
    unverified: list[str] = []
    complete = False
    for group in policy.hardware:
        shared = 0
        for name in group:
            spec = specs[name]
            verdicts = (
                (_verdict(observation, noise[name]), _verdict(candidate, noise[name]))
                if name in noise
                else ("none", "none")
            )
            if any(verdict in _NOISY for verdict in verdicts):
                noisy.append(name)
            left, right = _value(observation, spec), _value(candidate, spec)
            if left is None and right is None:
                continue
            if left is None or right is None:
                one_sided.append(name)
            elif _similarity(spec.kind, left, right) < 1.0:
                differs.append(name)
            elif verdicts != ("none", "none"):
                unverified.append(name)
            else:
                shared += 1
        complete = complete or shared == len(group)
    reasons = [f"hardware-differs:{name}" for name in differs]
    reasons += [f"hardware-one-sided:{name}" for name in one_sided]
    reasons += [f"hardware-noise:{name}" for name in noisy]
    if not reasons and not complete:
        reasons += [f"hardware-unverified:{name}" for name in unverified] or ["hardware-absent"]
    return tuple(reasons)


def _assess(
    observation: MatchProfile, candidate: MatchProfile, policy: MatchPolicy
) -> str | _Assessment:
    """The assessment of one candidate, or the reason it is dropped."""
    same_network = _same(observation, candidate, "ipPrefix")
    private = observation.private_mode
    if private and not same_network and not _same(observation, candidate, "timeZone"):
        return "private-context"
    contributions: list[Contribution] = []
    weights: list[float] = []  # of the scored attributes either profile holds
    for spec in policy.attributes:
        if spec.role == "volatile":
            continue
        if private and spec.role != "hard" and spec.name not in policy.private_soft:
            continue  # private browsing changes these: set aside
        left, right = _value(observation, spec), _value(candidate, spec)
        if left is None and right is None:
            continue
        weights.append(spec.weight)
        if left is None or right is None:
            continue  # evidence only one profile holds counts against the match
        if spec.kind == "version":
            new, old = _major(left), _major(right)
            if new is not None and old is not None and new < old:
                return f"downgrade:{spec.name}"
        similarity = _similarity(spec.kind, left, right)
        if private:
            if spec.name in policy.private_hard and similarity < 1.0:
                return f"hard:{spec.name}"
        elif spec.role == "hard" and similarity < 1.0 and spec.kind != "version":
            return f"hard:{spec.name}"
        elif spec.role == "ip" and not same_network and similarity < 1.0:
            return f"ip-context:{spec.name}"
        contributions.append(Contribution(spec.name, spec.weight, similarity))
    hard_names = {spec.name for spec in policy.attributes if spec.role == "hard"}
    # fsum, as sum() of floats gives another last digit before Python 3.12.
    covered = math.fsum(c.weight for c in contributions)
    hard_covered = math.fsum(c.weight for c in contributions if c.attribute in hard_names)
    if covered < policy.min_coverage * policy.weight() or hard_covered < (
        policy.min_hard_coverage * policy.weight("hard")
    ):
        return "coverage"
    score = math.fsum(c.weight * c.similarity for c in contributions) / math.fsum(weights)
    return _Assessment(tuple(contributions), score, _hardware(observation, candidate, policy))


def _same(observation: MatchProfile, candidate: MatchProfile, name: str) -> bool:
    value = observation.get(name)
    return value is not None and value == candidate.get(name)


def _recent(observation: MatchProfile, candidate: Candidate, window: timedelta) -> bool:
    if observation.observed_at is None or candidate.last_seen is None:
        return True
    return observation.observed_at - candidate.last_seen <= window


def match(
    observation: MatchProfile,
    candidates: Sequence[Candidate],
    *,
    policy: MatchPolicy = MATCH_V0,
) -> LinkDecision:
    """Link ``observation`` to one of ``candidates`` or declare a new visitor (plan §5.5)."""
    flags = _own_flags(observation)
    if observation.stored_id is not None:
        owners = sorted(
            (c for c in candidates if observation.stored_id in c.stored_ids),
            key=lambda c: c.visitor_id,
        )
        if owners:
            owner = owners[0]
            for name in ("os", "browser"):
                left, right = observation.get(name), owner.profile.get(name)
                if left is not None and right is not None and left != right:
                    flags.add("spoof")
            return LinkDecision(
                algo=policy.name,
                decision="link",
                visitor_id=owner.visitor_id,
                method="stored-id",
                score=1.0,
                candidates=len(owners),
                flags=tuple(sorted(flags)),
            )

    window = timedelta(days=policy.window_days)
    own_keys = _blocking_keys(observation)
    rejected: dict[str, str] = {}
    scored: list[tuple[Candidate, _Assessment]] = []
    considered = 0
    for candidate in candidates:
        if not _recent(observation, candidate, window):
            continue
        keys = _blocking_keys(candidate.profile)
        shared = sum(
            1 for name, value in own_keys.items() if value is not None and keys.get(name) == value
        )
        if shared < policy.min_blocking:
            continue
        considered += 1
        outcome = _assess(observation, candidate.profile, policy)
        if isinstance(outcome, str):
            rejected[candidate.visitor_id] = outcome
            continue
        scored.append((candidate, outcome))

    if not scored:
        return LinkDecision(
            algo=policy.name,
            decision="new",
            visitor_id=None,
            method=None,
            score=None,
            candidates=considered,
            rejected=rejected,
            flags=tuple(sorted(flags)),
        )

    def held(assessment: _Assessment) -> tuple[str, ...]:
        """Why a candidate cannot be linked; empty when it can."""
        reasons = list(assessment.hardware)
        if observation.private_mode:
            reasons.append("private-mode")
        if assessment.score < policy.tau_high:
            reasons.append("score")
        return tuple(reasons)

    def decide(assessment: _Assessment) -> str:
        if not held(assessment):
            return "link"
        return "probable" if assessment.score >= policy.tau_low else "new"

    def rank(item: tuple[Candidate, _Assessment]) -> tuple[Any, ...]:
        candidate, assessment = item
        seen = (candidate.last_seen - _EPOCH).total_seconds() if candidate.last_seen else None
        return (-assessment.score, seen is None, -(seen or 0.0), candidate.visitor_id)

    best, assessment = min(scored, key=rank)
    decision = decide(assessment)
    method = None if decision == "new" else "fuzzy"
    return LinkDecision(
        algo=policy.name,
        decision=decision,
        visitor_id=best.visitor_id if method else None,
        method=method,
        score=assessment.score,
        contributions=assessment.contributions,
        candidates=considered,
        rejected=rejected,
        flags=tuple(sorted(flags)),
        held=held(assessment),
    )
