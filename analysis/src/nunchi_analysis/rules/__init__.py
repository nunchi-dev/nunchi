"""Cross-signal consistency rules (plan §5.7). See analysis/docs/rules.md.

``evaluate(evidence)`` runs rule set ``rules-v1`` (25 rules) with reference data
``reference-v1`` and returns one ``RuleResult`` per rule, in plan order (``R01`` to ``R25``).
Rules are identified by their stable kebab-case ``Rule.id`` (``ruleId`` in documents).
"""

from __future__ import annotations

from collections.abc import Mapping
from types import MappingProxyType
from typing import Final

from nunchi_analysis.evidence import EVIDENCE_MERGE_V2, Evidence, merged
from nunchi_analysis.rules.catalog import RULES_V1
from nunchi_analysis.rules.engine import (
    SEVERITIES,
    STATUSES,
    Citation,
    Fact,
    Outcome,
    Rule,
    RuleContext,
    RuleResult,
    explain,
)
from nunchi_analysis.rules.reference import REFERENCE_V1, Reference
from nunchi_analysis.rules.verdicts import (
    LABELS,
    VERDICT_NAMES,
    VERDICTS,
    evidence_item,
    evidence_signals,
    verdict_of,
    verdicts,
)
from nunchi_analysis.versioning import UnknownAlgorithmError

__all__ = [
    "LABELS",
    "REFERENCE_V1",
    "RULE_SETS",
    "SEVERITIES",
    "STATUSES",
    "VERDICTS",
    "VERDICT_NAMES",
    "Citation",
    "Fact",
    "Outcome",
    "Reference",
    "Rule",
    "RuleContext",
    "RuleResult",
    "evaluate",
    "evidence_item",
    "evidence_signals",
    "explain",
    "get_rule_set",
    "rule_reference",
    "verdict_of",
    "verdicts",
]

RULE_SETS: Final[Mapping[str, tuple[Rule, ...]]] = MappingProxyType(
    # Plan §5.7 rules (R01-R25) first, then the indicators (I01 to I03).
    {"rules-v1": tuple(sorted(RULES_V1, key=lambda r: (not r.ref.startswith("R"), r.ref)))}
)
_REFERENCES: Final[Mapping[str, Reference]] = MappingProxyType({"rules-v1": REFERENCE_V1})
_MERGES: Final[Mapping[str, str]] = MappingProxyType({"rules-v1": EVIDENCE_MERGE_V2})


def rule_reference(name: str) -> str:
    """Id of the reference data pinned to a rule set (for example ``reference-v1``)."""
    get_rule_set(name)
    return _REFERENCES[name].name


def get_rule_set(name: str) -> tuple[Rule, ...]:
    try:
        return RULE_SETS[name]
    except KeyError:
        raise UnknownAlgorithmError(f"unknown rule set {name!r}") from None


def evaluate(
    evidence: Evidence,
    *,
    rule_set: str = "rules-v1",
    reference: Reference | None = None,
) -> tuple[RuleResult, ...]:
    """Run every rule of ``rule_set`` on one session, after the merge rules it is pinned to.

    ``reference`` replaces the rule set's pinned reference data; derived documents always use the
    pinned data, so only analyses and tests pass another one.
    """
    rules = get_rule_set(rule_set)
    context = RuleContext(merged(evidence, _MERGES[rule_set]), reference or _REFERENCES[rule_set])
    return tuple(rule.evaluate(context) for rule in rules)
