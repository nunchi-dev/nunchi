"""Visitor linking v0 (plan §5.5): stored identifier first, then fuzzy matching.

See analysis/docs/matching.md.
"""

from nunchi_analysis.matching.engine import (
    MATCH_V0,
    AttributeSpec,
    Candidate,
    Contribution,
    LinkDecision,
    MatchPolicy,
    match,
)
from nunchi_analysis.matching.profile import PROFILE, MatchProfile, ip_prefix, profile_from_evidence

__all__ = [
    "MATCH_V0",
    "PROFILE",
    "AttributeSpec",
    "Candidate",
    "Contribution",
    "LinkDecision",
    "MatchPolicy",
    "MatchProfile",
    "ip_prefix",
    "match",
    "profile_from_evidence",
]
