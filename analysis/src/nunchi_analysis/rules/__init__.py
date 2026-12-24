"""Cross-signal consistency rules (plan §5.7). See analysis/docs/rules.md.

``evaluate(evidence)`` runs rule set ``rules-v1`` (25 rules and 3 indicators) with reference
data ``reference-v1`` and returns one ``RuleResult`` per rule, in plan order (``R01`` to ``R25``,
then the indicators). ``rules-v2`` keeps those rules and adds ``R26`` to ``R50`` and the
indicators ``I04`` to ``I07`` (``standardized-values``, ``software-hints``, ``vm-rdp-emulator``,
``antidetect-signals``), with reference data ``reference-v2``. Rules are
identified by their stable kebab-case ``Rule.id`` (``ruleId`` in documents).
"""

from __future__ import annotations

from collections.abc import Mapping
from types import MappingProxyType
from typing import Final

from nunchi_analysis.evidence import EVIDENCE_MERGE_V2, Evidence, merged
from nunchi_analysis.rules.catalog import RULES_V1
from nunchi_analysis.rules.catalog_v2 import RULES_V2_ADDED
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
from nunchi_analysis.rules.reference import REFERENCE_V1, REFERENCE_V2, Reference
from nunchi_analysis.rules.verdicts import (
    LABELS,
    VERDICT_ALGOS,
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
    "REFERENCE_V2",
    "RULE_SETS",
    "SEVERITIES",
    "STATUSES",
    "VERDICTS",
    "VERDICT_ALGOS",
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


def _plan_order(rules: list[Rule]) -> tuple[Rule, ...]:
    """Plan rules (``R01``, ``R02``…) first, then the indicators (``I01``…)."""
    return tuple(sorted(rules, key=lambda r: (not r.ref.startswith("R"), r.ref)))


RULE_SETS: Final[Mapping[str, tuple[Rule, ...]]] = MappingProxyType(
    {
        "rules-v1": _plan_order(RULES_V1),
        "rules-v2": _plan_order([*RULES_V1, *RULES_V2_ADDED]),
    }
)
_REFERENCES: Final[Mapping[str, Reference]] = MappingProxyType(
    {"rules-v1": REFERENCE_V1, "rules-v2": REFERENCE_V2}
)
_MERGES: Final[Mapping[str, str]] = MappingProxyType(
    {"rules-v1": EVIDENCE_MERGE_V2, "rules-v2": EVIDENCE_MERGE_V2}
)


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
