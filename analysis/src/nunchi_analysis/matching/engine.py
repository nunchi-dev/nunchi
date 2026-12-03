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
5. **IP context.** Inside the same /24, canvas, font and shader-precision changes are tolerated
   (left out of the score); outside it they must match like hard attributes.
6. **Private mode** (storage cleared, so lenient): only OS, browser, CPU architecture, colour
   depth and logical cores drop a candidate; the candidate must share the IP prefix or the time
   zone; the score covers the hard attributes and the locale (time zone, languages,
   Accept-Language), which private browsing does not change; the decision is at most
   ``probable``.
7. **Coverage.** The attributes that enter the score must carry at least ``min_coverage`` of
   the policy's weight and ``min_hard_coverage`` of its hard weight; otherwise there is too little
   evidence to compare and the candidate is dropped (``coverage``). Attributes left out of the
   score (tolerated inside the same /24, or set aside in private mode) and sets empty on both
   sides do not count. The profiles must also agree on ``min_distinctive`` of the weight of the
   distinctive attributes (canvas, fonts, WebGL renderer, parameters and extensions, audio,
   voices; weight times similarity): user agent, screen, hardware and locale are shared by every
   device of a model in a region, so they alone never link.
8. **Score**: weighted mean of per-attribute similarity (exact 0/1, Jaccard for sets, relative
   distance for numbers) over attributes both sides have.
9. **Decision**: ``link`` at score ≥ τ_high, ``probable`` (held for more evidence) at τ_low or more,
   otherwise ``new``.
10. **Flags**: ``spoof`` for an OS or browser change under a stored identifier, or a user agent
    that contradicts ``navigator.platform``; ``bot`` when ``Accept-Language`` and
    ``navigator.languages`` disagree on the primary language.
11. **Audit**: method, score, top contributing attributes and the reason each candidate was
    dropped.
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
    distinctive: frozenset[str]
    tau_high: float
    tau_low: float
    window_days: int
    min_coverage: float
    min_hard_coverage: float
    min_distinctive: float

    def weight(self, role: str | None = None) -> float:
        """Total weight of the scored attributes (every role but volatile), or of one role."""
        return sum(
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
    distinctive=frozenset(
        {
            "canvas",
            "fonts",
            "webglRenderer",
            "webglParameters",
            "webglExtensions",
            "audio",
            "voices",
        }
    ),
    tau_high=0.85,
    tau_low=0.65,
    window_days=30,
    min_coverage=0.5,
    min_hard_coverage=0.75,
    min_distinctive=2.0,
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
        return (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(float(value))
        )
    if kind == "version":
        return isinstance(value, str)
    return True


def _similarity(kind: str, left: Any, right: Any) -> float:
    if kind == "set":
        a, b = frozenset(left), frozenset(right)
        union = a | b
        return 1.0 if not union else len(a & b) / len(union)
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
        base = tag.strip().split(";")[0].split("-")[0].lower()
        if base and base != "*":
            return base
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


def _evaluate(
    observation: MatchProfile, candidate: MatchProfile, policy: MatchPolicy
) -> tuple[str | None, tuple[Contribution, ...]]:
    """``(rejection reason or None, contributions)`` for one candidate."""
    same_network = _same(observation, candidate, "ipPrefix")
    private = observation.private_mode
    if private and not same_network and not _same(observation, candidate, "timeZone"):
        return "private-context", ()
    contributions: list[Contribution] = []
    hard_names = {spec.name for spec in policy.attributes if spec.role == "hard"}
    distinctive = 0.0  # weight times similarity of the distinctive attributes both sides hold
    for spec in policy.attributes:
        left, right = observation.get(spec.name), candidate.get(spec.name)
        if left is None or right is None or spec.role == "volatile":
            continue
        if not (_comparable(spec.kind, left) and _comparable(spec.kind, right)):
            continue
        if spec.kind == "set" and not left and not right:
            continue  # no plugins, voices or extensions on either side: nothing to compare
        if spec.kind == "version":
            new, old = _major(left), _major(right)
            if new is not None and old is not None and new < old:
                return f"downgrade:{spec.name}", ()
        similarity = _similarity(spec.kind, left, right)
        if spec.name in policy.distinctive:  # scored or not: a tolerated difference adds nothing
            distinctive += spec.weight * similarity
        if private:
            if spec.name in policy.private_hard and similarity < 1.0:
                return f"hard:{spec.name}", ()
            if spec.role == "hard" or spec.name in policy.private_soft:
                contributions.append(Contribution(spec.name, spec.weight, similarity))
            continue
        if spec.role == "hard" and similarity < 1.0 and spec.kind != "version":
            return f"hard:{spec.name}", ()
        if spec.role == "ip":
            if same_network:
                continue  # tolerated inside the same /24
            if similarity < 1.0:
                return f"ip-context:{spec.name}", ()
        contributions.append(Contribution(spec.name, spec.weight, similarity))
    # Coverage counts what enters the score, never attributes skipped above.
    covered = sum(c.weight for c in contributions)
    hard_covered = sum(c.weight for c in contributions if c.attribute in hard_names)
    if (
        covered < policy.min_coverage * policy.weight()
        or hard_covered < policy.min_hard_coverage * policy.weight("hard")
        or distinctive < policy.min_distinctive
    ):
        return "coverage", ()
    return None, tuple(contributions)


def _same(observation: MatchProfile, candidate: MatchProfile, name: str) -> bool:
    value = observation.get(name)
    return value is not None and value == candidate.get(name)


def _score(contributions: Sequence[Contribution]) -> float:
    total = sum(c.weight for c in contributions)
    if total == 0:
        return 0.0
    return sum(c.weight * c.similarity for c in contributions) / total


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
    scored: list[tuple[float, Candidate, tuple[Contribution, ...]]] = []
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
        reason, contributions = _evaluate(observation, candidate.profile, policy)
        if reason is not None:
            rejected[candidate.visitor_id] = reason
            continue
        scored.append((_score(contributions), candidate, contributions))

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

    def rank(item: tuple[float, Candidate, tuple[Contribution, ...]]) -> tuple[Any, ...]:
        score, candidate, _ = item
        seen = (candidate.last_seen - _EPOCH).total_seconds() if candidate.last_seen else None
        return (-score, seen is None, -(seen or 0.0), candidate.visitor_id)

    score, best, contributions = min(scored, key=rank)
    if score >= policy.tau_high and not observation.private_mode:
        decision, method = "link", "fuzzy"
    elif score >= policy.tau_low:
        decision, method = "probable", "fuzzy"
    else:
        decision, method = "new", None
    return LinkDecision(
        algo=policy.name,
        decision=decision,
        visitor_id=best.visitor_id if method else None,
        method=method,
        score=score,
        contributions=contributions,
        candidates=considered,
        rejected=rejected,
        flags=tuple(sorted(flags)),
    )
