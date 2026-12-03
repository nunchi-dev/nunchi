"""Consistency rule engine (plan §5.7): explainable verdicts over raw evidence.

A rule reads raw values from an ``Evidence`` and returns one of three statuses:

- ``hit``: the values contradict each other; ``finding`` and ``params`` say how;
- ``pass``: the rule could check its inputs and found them consistent;
- ``skipped``: an input is missing or no reference data covers it (never a silent pass).

Every result cites the values it used as ``Citation(signal, ctx, path, value)``: ``path`` is a
JSON Pointer into that ``SignalResult`` record (``/raw/platform``, ``/rawRuns``), or into the
capture server's adapter outputs when ``signal`` is ``network`` (``/ja4``). Findings are stable
codes with structured params, so user interfaces can phrase them in any language; ``explain``
renders an English sentence.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Final

from nunchi_analysis.canonical import canonical_bytes, canonical_json
from nunchi_analysis.contract import SIGNALS, SignalResult
from nunchi_analysis.evidence import SERVER, Evidence, record_context
from nunchi_analysis.normalize import UserAgent, parse_user_agent

__all__ = [
    "PARAM_BYTES_MAX",
    "PARAM_TEXT_MAX",
    "SEVERITIES",
    "STATUSES",
    "Citation",
    "Fact",
    "Outcome",
    "Rule",
    "RuleContext",
    "RuleResult",
    "explain",
    "hit",
    "ok",
    "skip",
]

STATUSES: Final = ("hit", "pass", "skipped")
SEVERITIES: Final = ("info", "low", "medium", "high")
NETWORK: Final = "network"
_RULE_ID: Final = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


@dataclass(frozen=True, slots=True)
class Citation:
    """A raw value a rule used: ``signal`` record (or ``network``), context, JSON Pointer."""

    signal: str
    ctx: str | None
    path: str
    value: Any = field(hash=False)

    def as_dict(self) -> dict[str, Any]:
        return {"ctx": self.ctx, "path": self.path, "signal": self.signal, "value": self.value}


@dataclass(frozen=True, slots=True)
class Fact:
    """A value read from the evidence together with its citation."""

    value: Any = field(hash=False)
    citation: Citation


PARAM_TEXT_MAX: Final = 256
"""Longest string a rule's params hold. Only a value from a record can be longer: it is cut to its
first 255 characters, followed by ``…``."""

PARAM_BYTES_MAX: Final = 4096
"""Largest canonical form of one param value: an array keeps as many of its first items as fit.
Params are copied into ``derived/anomalies.json`` and the visitor report, whose schema has no
digest form for them, so every value built from a record stays within the 4 KiB that the bundle
contract lets a document embed in full (evidence-bundle.md, "Limits on bundle files"). The cited
values themselves stay in ``evidence``, in full or digested."""


def _bounded(value: Any) -> Any:
    if isinstance(value, str):
        return value if len(value) <= PARAM_TEXT_MAX else value[: PARAM_TEXT_MAX - 1] + "…"
    if isinstance(value, (list, tuple)):
        kept: list[Any] = []
        size = 2  # the brackets
        for item in value:
            item = _bounded(item)
            size += len(canonical_bytes(item)) + (1 if kept else 0)
            if size > PARAM_BYTES_MAX:
                break
            kept.append(item)
        return kept
    return value


@dataclass(frozen=True, slots=True)
class Outcome:
    """What a rule check returns before rule metadata is attached. Its params are bounded by
    ``PARAM_TEXT_MAX`` and ``PARAM_BYTES_MAX``."""

    status: str
    finding: str
    params: Mapping[str, Any] = field(default_factory=dict, hash=False)
    evidence: tuple[Citation, ...] = ()

    def __post_init__(self) -> None:
        bounded = {key: _bounded(value) for key, value in self.params.items()}
        object.__setattr__(self, "params", bounded)


def _facts_to_citations(facts: Sequence[Fact | Citation | None]) -> tuple[Citation, ...]:
    out: list[Citation] = []
    for item in facts:
        if item is None:
            continue
        citation = item.citation if isinstance(item, Fact) else item
        if citation not in out:
            out.append(citation)
    return tuple(out)


def hit(finding: str, params: Mapping[str, Any], *facts: Fact | Citation | None) -> Outcome:
    return Outcome("hit", finding, dict(params), _facts_to_citations(facts))


def ok(finding: str, params: Mapping[str, Any], *facts: Fact | Citation | None) -> Outcome:
    return Outcome("pass", finding, dict(params), _facts_to_citations(facts))


def skip(
    missing: Sequence[str], *facts: Fact | Citation | None, finding: str = "missing-input"
) -> Outcome:
    return Outcome(
        "skipped", finding, {"missing": sorted(set(missing))}, _facts_to_citations(facts)
    )


def _server_only(signal_id: str) -> bool:
    """Whether the registry lists the server as the signal's only context (the ``net.*``
    captures): no client record may stand in for it."""
    meta = SIGNALS.get(signal_id)
    contexts = meta.get("contexts") if isinstance(meta, Mapping) else None
    return isinstance(contexts, (list, tuple)) and tuple(contexts) == (SERVER,)


def _pointer(path: Sequence[str | int]) -> str:
    return "".join("/" + str(token).replace("~", "~0").replace("/", "~1") for token in path)


class RuleContext:
    """Read access to one session's raw evidence, with citations."""

    def __init__(self, evidence: Evidence, reference: Any) -> None:
        self.evidence = evidence
        self.reference = reference

    def records(self, signal_id: str) -> Mapping[str, SignalResult]:
        return self.evidence.records(signal_id)

    def record(self, signal_id: str, ctx: str | None = None) -> SignalResult | None:
        """The record in ``ctx``, or the primary one. A signal only the server captures is read
        from the server's record whatever ``ctx`` says: ``evidence-merge-v1`` already sets client
        records of such signals aside, and the rules must not depend on that alone."""
        if _server_only(signal_id):
            ctx = SERVER
        if ctx is None:
            return self.evidence.primary(signal_id)
        return self.evidence.records(signal_id).get(ctx)

    def fact(self, signal_id: str, *path: str | int, ctx: str | None = None) -> Fact | None:
        """The raw value at ``path`` of a successful record, or ``None`` when absent/null."""
        record = self.record(signal_id, ctx)
        if record is None or not record.ok:
            return None
        value: Any = record.raw
        for token in path:
            if isinstance(value, list) and isinstance(token, int) and 0 <= token < len(value):
                value = value[token]
                continue
            if isinstance(value, Mapping) and isinstance(token, str) and token in value:
                value = value[token]
                continue
            return None
        if value is None:
            return None
        filed = record_context(record)
        return Fact(value, Citation(signal_id, filed, _pointer(["raw", *path]), value))

    def network(self, name: str) -> Fact | None:
        value = self.evidence.network.get(name)
        if value is None:
            return None
        return Fact(value, Citation(NETWORK, None, _pointer([name]), value))

    def header(self, name: str) -> Fact | None:
        """First value of an HTTP request header (case-insensitive) from ``net.http.headers``.

        Headers are read in wire order as ``{name, value}`` objects or ``[name, value]`` pairs.
        """
        headers = self.fact("net.http.headers", "headers")
        if headers is None or not isinstance(headers.value, list):
            return None
        wanted = name.lower()
        for index, item in enumerate(headers.value):
            if isinstance(item, Mapping):
                key, value, slot = item.get("name"), item.get("value"), "value"
            elif isinstance(item, list) and len(item) == 2:
                key, value, slot = item[0], item[1], "1"
            else:
                continue
            if isinstance(key, str) and key.lower() == wanted and isinstance(value, str):
                path = f"/raw/headers/{index}/{slot}"
                return Fact(value, Citation("net.http.headers", headers.citation.ctx, path, value))
        return None

    def claimed_ua(self) -> tuple[UserAgent, Fact] | None:
        """The user agent the client claims: ``navigator.userAgent``, else the HTTP header."""
        fact = self.fact("env.navigator", "userAgent") or self.header("user-agent")
        if fact is None or not isinstance(fact.value, str) or not fact.value:
            return None
        return parse_user_agent(fact.value), fact


@dataclass(frozen=True, slots=True)
class Rule:
    """A consistency rule.

    ``id`` is the stable kebab-case rule id (``ruleId`` in documents and reports), frozen once on
    ``main``; ``ref`` is its row in plan §5.7 (``R01``…``R25``); ``algo`` is the versioned
    implementation ``rule-<id>-v<N>``.
    """

    id: str
    ref: str
    algo: str
    title: str
    targets: tuple[str, ...]
    severity: str
    inputs: tuple[str, ...]
    check: Callable[[RuleContext], Outcome] = field(compare=False, repr=False)

    def __post_init__(self) -> None:
        if self.severity not in SEVERITIES:
            raise ValueError(f"{self.id}: unknown severity {self.severity!r}")
        if not _RULE_ID.match(self.id) or not re.fullmatch(
            rf"rule-{self.id}-v[1-9][0-9]*", self.algo
        ):
            raise ValueError(f"bad rule id {self.id!r} or algorithm id {self.algo!r}")

    def evaluate(self, context: RuleContext) -> RuleResult:
        outcome = self.check(context)
        if outcome.status not in STATUSES:
            raise ValueError(f"{self.id}: unknown status {outcome.status!r}")
        return RuleResult(rule=self, outcome=outcome)


@dataclass(frozen=True, slots=True)
class RuleResult:
    """A rule's verdict on one session."""

    rule: Rule
    outcome: Outcome

    @property
    def status(self) -> str:
        return self.outcome.status

    @property
    def finding(self) -> str:
        return self.outcome.finding

    @property
    def params(self) -> Mapping[str, Any]:
        return MappingProxyType(dict(self.outcome.params))

    @property
    def evidence(self) -> tuple[Citation, ...]:
        return self.outcome.evidence

    def as_dict(self) -> dict[str, Any]:
        return {
            "algo": self.rule.algo,
            "evidence": [citation.as_dict() for citation in self.outcome.evidence],
            "finding": self.outcome.finding,
            "params": dict(self.outcome.params),
            "ref": self.rule.ref,
            "ruleId": self.rule.id,
            "severity": self.rule.severity,
            "status": self.outcome.status,
            "targets": list(self.rule.targets),
        }


def explain(result: RuleResult) -> str:
    """One English sentence for a result (not part of any derived document)."""
    params = ", ".join(
        f"{key}={canonical_json(value)}" for key, value in sorted(result.outcome.params.items())
    )
    cited = "; ".join(
        f"{c.signal}{'@' + c.ctx if c.ctx else ''}{c.path} = {canonical_json(c.value)}"
        for c in result.outcome.evidence
    )
    head = f"{result.rule.ref} {result.rule.id}: {result.status} ({result.finding}"
    head += f": {params})" if params else ")"
    return f"{head}. Evidence: {cited}." if cited else f"{head}."
