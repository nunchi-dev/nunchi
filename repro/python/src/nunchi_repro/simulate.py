"""Synthetic-cohort simulator: browsers whose raw signals follow declared distributions.

A cohort spec (``repro/simulate/cohorts/*.yaml``) declares categorical variables, optionally
conditioned on an earlier variable, templates that turn a sampled browser into raw signal records,
and how browsers change between visits (browser updates, a new monitor). ``generate`` samples
browser instances and their visits and emits one collect payload per visit, plus the ground truth
(which instance produced each payload) that visitor-linking experiments score against.

Output is a pure function of the spec, the seed and the number of browsers: the generator uses its
own SplitMix64 stream, not ``random``, so a cohort is byte-identical on every Python version.
Synthetic data only: nothing here is derived from real visitors.
"""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml
from nunchi_analysis.contract import REGISTRY_VERSION

from nunchi_repro.canonical import sha256_hex

__all__ = ["CohortSpec", "SimulationError", "SplitMix64", "Visit", "generate"]

_MASK = (1 << 64) - 1
SDK_BUILD = {"version": "0.0.0", "buildHash": "synthetic"}
EVENTS = ("browserUpdate", "languageChange", "screenChange")
# The raw version each simulated signal is written in: the shape these functions produce, not
# whatever the registry says today. A test compares both, so a new version is never claimed unseen.
RAW_VERSIONS = {"env.navigator": 2, "env.hardware": 1, "env.screen": 2}
UNDEFINED = {"$js": "undefined"}


class SimulationError(ValueError):
    """Raised for malformed cohort specs."""


class SplitMix64:
    """Small, fast, fully specified PRNG (Steele, Lea and Flood, 2014)."""

    def __init__(self, seed: int) -> None:
        self.state = seed & _MASK

    def next(self) -> int:
        self.state = (self.state + 0x9E3779B97F4A7C15) & _MASK
        z = self.state
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & _MASK
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & _MASK
        return z ^ (z >> 31)

    def below(self, n: int) -> int:
        """Uniform integer in [0, n) without modulo bias."""
        if n <= 0:
            raise ValueError("n must be positive")
        limit = (1 << 64) - ((1 << 64) % n)
        while True:
            value = self.next()
            if value < limit:
                return value % n

    def chance(self, probability: float) -> bool:
        return (self.next() >> 11) < probability * (1 << 53)

    def weighted(self, weights: Mapping[str, int]) -> str:
        total = sum(weights.values())
        pick = self.below(total)
        for value, weight in weights.items():
            if pick < weight:
                return value
            pick -= weight
        raise AssertionError("unreachable")

    def uuid4(self) -> str:
        value = (self.next() << 64) | self.next()
        return str(uuid.UUID(int=value, version=4))


@dataclass(frozen=True)
class Variable:
    name: str
    given: str | None
    # parent value (or "" without parent) -> {value: relative weight}
    weights: Mapping[str, Mapping[str, int]]

    def sample(
        self, rng: SplitMix64, assignment: Mapping[str, str], *, other_than: str | None = None
    ) -> str | None:
        """Draws a value. With ``other_than``, a different value: the current one is left out
        and the others keep their relative weights. ``None`` when there is no other value."""
        key = assignment[self.given] if self.given else ""
        if key not in self.weights:
            raise SimulationError(f"{self.name}: no weights for {self.given}={key!r}")
        weights = self.weights[key]
        if other_than is not None:
            weights = {value: weight for value, weight in weights.items() if value != other_than}
            if not weights:
                return None
        return rng.weighted(weights)


def _weights(name: str, raw: Any) -> dict[str, int]:
    if not isinstance(raw, Mapping) or not raw:
        raise SimulationError(f"{name}: weights must be a non-empty mapping")
    out = {}
    for value, weight in raw.items():
        if not isinstance(weight, int) or isinstance(weight, bool) or weight <= 0:
            raise SimulationError(f"{name}: weight of {value!r} must be a positive integer")
        out[str(value)] = weight
    return out


@dataclass(frozen=True)
class CohortSpec:
    name: str
    start: dt.datetime
    visits: tuple[int, int]
    gap_hours: tuple[int, int]
    events: Mapping[str, float]
    variables: tuple[Variable, ...]
    templates: Mapping[str, Mapping[str, Any]]
    source: Mapping[str, Any] = field(default_factory=dict)

    @classmethod
    def load(cls, path: str | Path) -> CohortSpec:
        return cls.from_dict(yaml.safe_load(Path(path).read_text(encoding="utf-8")))

    @classmethod
    def from_dict(cls, data: Any) -> CohortSpec:
        if not isinstance(data, Mapping) or data.get("specVersion") != 1:
            raise SimulationError("a cohort spec is a mapping with specVersion 1")
        variables: list[Variable] = []
        for name, raw in data.get("variables", {}).items():
            if isinstance(raw, Mapping) and "given" in raw:
                parent = str(raw["given"])
                if parent not in {v.name for v in variables}:
                    raise SimulationError(f"{name}: given {parent!r} must be declared earlier")
                table = {
                    str(k): _weights(f"{name}[{k}]", v) for k, v in raw.items() if k != "given"
                }
                variables.append(Variable(str(name), parent, table))
            else:
                variables.append(Variable(str(name), None, {"": _weights(str(name), raw)}))
        names = {v.name for v in variables}
        for required in ("os", "browser", "major", "languages", "screen"):
            if required not in names:
                raise SimulationError(f"variable {required!r} is required")
        events = {key: float(data.get("events", {}).get(key, 0.0)) for key in EVENTS}
        if any(not 0 <= p <= 1 for p in events.values()):
            raise SimulationError("event probabilities lie in [0, 1]")
        visits = (int(data["visits"]["min"]), int(data["visits"]["max"]))
        gaps = (int(data["gapHours"]["min"]), int(data["gapHours"]["max"]))
        if not 1 <= visits[0] <= visits[1] or not 0 <= gaps[0] <= gaps[1]:
            raise SimulationError("visits and gapHours need 1 <= min <= max (gaps from 0)")
        start = dt.datetime.fromisoformat(str(data["start"]).replace("Z", "+00:00"))
        if start.tzinfo is None:
            # A start without an offset (a YAML date, or a timestamp without Z) means UTC, never
            # the local time of the machine that runs the tool: output must not depend on it.
            start = start.replace(tzinfo=dt.UTC)
        return cls(
            name=str(data["name"]),
            start=start.astimezone(dt.UTC),
            visits=visits,
            gap_hours=gaps,
            events=events,
            variables=tuple(variables),
            templates=data.get("templates", {}),
            source=dict(data),
        )

    def variable(self, name: str) -> Variable:
        return next(v for v in self.variables if v.name == name)


def _template(spec: Any, state: Mapping[str, str]) -> Any:
    if isinstance(spec, Mapping):
        if "$js" in spec:  # a jsvalue, such as {"$js": "undefined"}, is a value and not a lookup
            return dict(spec)
        for key in (f"{state['browser']}/{state['os']}", state["browser"], state["os"], "*"):
            if key in spec:
                return _template(spec[key], state)
        raise SimulationError(f"no template for {state['browser']}/{state['os']}")
    if isinstance(spec, str):
        return spec.format_map(state)
    return spec


def _declared(spec: CohortSpec, signal_id: str, state: Mapping[str, str]) -> dict[str, Any]:
    """The fields the spec's template sets for this browser."""
    template = spec.templates.get(signal_id, {})
    return {name: _template(value, state) for name, value in template.items()}


def _app_version(user_agent: str) -> str:
    tail = user_agent.split("/", 1)[1] if "/" in user_agent else user_agent
    if "Firefox/" in user_agent:  # only the first word of the platform: "5.0 (Windows)"
        version, _, platform = tail.partition(" (")
        return f"{version} ({platform.split(';')[0].split(' ')[0]})"
    return tail


def _navigator(spec: CohortSpec, state: Mapping[str, str]) -> dict[str, Any]:
    fields: dict[str, Any] = {
        "javaEnabled": False,
        # Only IE has these, so every browser a cohort declares reads them as undefined.
        "userLanguage": UNDEFINED,
        "browserLanguage": UNDEFINED,
        "systemLanguage": UNDEFINED,
        "cpuClass": UNDEFINED,
    }
    fields |= _declared(spec, "env.navigator", state)
    languages = state["languages"].split(",")
    return fields | {
        "appVersion": _app_version(fields["userAgent"]),
        "language": languages[0],
        "languages": languages,
    }


def _screen(spec: CohortSpec, state: Mapping[str, str]) -> dict[str, Any]:
    """A maximized window on one screen; the spec's ``env.screen`` template may set any field."""
    width, height, depth = (int(part) for part in state["screen"].split("x"))
    taskbar = int(state.get("taskbar", "0"))
    available = height - taskbar
    top = taskbar if state["os"] == "macos" else 0
    fields = {
        "width": width,
        "height": height,
        "availWidth": width,
        "availHeight": available,
        "availLeft": 0,
        "availTop": top,
        "colorDepth": depth,
        "pixelDepth": depth,
        "orientationType": "landscape-primary",
        "orientationAngle": 0,
        "isExtended": None,
        "devicePixelRatio": float(state.get("devicePixelRatio", "1")),
        "innerWidth": width,
        "innerHeight": available - int(state.get("toolbar", "0")),
        "outerWidth": width,
        "outerHeight": available,
        "screenX": 0,
        "screenY": top,
        "visualViewportScale": 1,
        "scrollbarWidth": 0,
        "refreshRateHz": None,
        "deviceXDPI": None,
        "deviceYDPI": None,
    }
    return fields | _declared(spec, "env.screen", state)


def _hardware(spec: CohortSpec, state: Mapping[str, str]) -> dict[str, Any]:
    memory = state.get("deviceMemory")
    fields = {
        "hardwareConcurrency": int(state.get("hardwareConcurrency", "8")),
        "deviceMemory": int(memory) if memory else None,
        "maxTouchPoints": 0,
        "msMaxTouchPoints": None,
        "jsHeapSizeLimit": None,
    }
    return fields | _declared(spec, "env.hardware", state)


def _result(signal_id: str, raw: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": signal_id,
        "v": RAW_VERSIONS[signal_id],
        "ctx": "window",
        "ok": True,
        "err": None,
        "ms": 0.0,
        "raw": raw,
        "runs": 1,
    }


def _iso(moment: dt.datetime) -> str:
    return moment.astimezone(dt.UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass(frozen=True)
class Visit:
    browser: str  # ground-truth instance id
    index: int  # 1-based visit number of this instance
    events: tuple[str, ...]  # changes applied before this visit
    payload: dict[str, Any]

    def truth(self) -> dict[str, Any]:
        return {
            "payloadId": self.payload["payloadId"],
            "sid": self.payload["sid"],
            "browser": self.browser,
            "visit": self.index,
            "events": list(self.events),
        }


def _payload(spec: CohortSpec, rng: SplitMix64, state: Mapping[str, str], at: dt.datetime) -> dict:
    navigator = _navigator(spec, state)
    screen = _screen(spec, state)
    hardware = _hardware(spec, state)
    summary = {
        "userAgent": navigator["userAgent"],
        "platform": navigator["platform"],
        "languages": navigator["languages"],
        "timeZone": state.get("timeZone", "UTC"),
        "screen": [screen["width"], screen["height"], screen["colorDepth"]],
        "devicePixelRatio": screen["devicePixelRatio"],
        "hardwareConcurrency": hardware["hardwareConcurrency"],
    }
    return {
        "payloadVersion": 1,
        "sid": f"syn_{rng.next():016x}",
        "nonce": f"n_{rng.next():016x}",
        "payloadId": rng.uuid4(),
        "attempt": 1,
        "mode": "full",
        "envDigest": sha256_hex(summary),
        "sdk": dict(SDK_BUILD),
        "registryVersion": REGISTRY_VERSION,
        "consentLevel": "T1",
        "startedAt": _iso(at),
        "finishedAt": _iso(at + dt.timedelta(milliseconds=250)),
        "page": {"origin": "https://synthetic.invalid", "path": "/"},
        "signals": [
            _result("env.navigator", navigator),
            _result("env.hardware", hardware),
            _result("env.screen", screen),
        ],
    }


def generate(spec: CohortSpec, *, browsers: int, seed: int) -> list[Visit]:
    """Samples ``browsers`` instances and all their visits, ordered by visit time."""
    if browsers < 1:
        raise SimulationError("at least one browser")
    rng = SplitMix64(seed)
    timed: list[tuple[dt.datetime, int, Visit]] = []
    order = 0
    for number in range(1, browsers + 1):
        state = {}
        for variable in spec.variables:
            state[variable.name] = variable.sample(rng, state)
        at = spec.start + dt.timedelta(minutes=rng.below(24 * 60))
        count = spec.visits[0] + rng.below(spec.visits[1] - spec.visits[0] + 1)
        for index in range(1, count + 1):
            events: list[str] = []
            if index > 1:
                span = spec.gap_hours[1] - spec.gap_hours[0] + 1
                at += dt.timedelta(hours=spec.gap_hours[0] + rng.below(span))
                if rng.chance(spec.events["browserUpdate"]):
                    state["major"] = str(int(state["major"]) + 1)
                    events.append("browserUpdate")
                # An event changes its value: the new one is drawn from the others, so the
                # declared probability is the rate of real changes and truth.jsonl never
                # records a change that left the browser as it was.
                if rng.chance(spec.events["languageChange"]):
                    languages = spec.variable("languages").sample(
                        rng, state, other_than=state["languages"]
                    )
                    if languages is not None:
                        state["languages"] = languages
                        if any(v.name == "timeZone" for v in spec.variables):
                            state["timeZone"] = spec.variable("timeZone").sample(rng, state)
                        events.append("languageChange")
                if rng.chance(spec.events["screenChange"]):
                    screen = spec.variable("screen").sample(rng, state, other_than=state["screen"])
                    if screen is not None:
                        state["screen"] = screen
                        events.append("screenChange")
            visit = Visit(f"b{number:05d}", index, tuple(events), _payload(spec, rng, state, at))
            timed.append((at, order, visit))
            order += 1
    timed.sort(key=lambda item: (item[0], item[1]))
    return [visit for _, _, visit in timed]
