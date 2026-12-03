"""Visitor-linking experiments on synthetic cohorts (plan §5.6, §10.2).

A matcher assigns every payload a cluster key; ground truth says which browser instance produced
it. The report gives the pairwise precision and recall of the implied links, the share of browsers
merged with another browser (false merges) or split over several keys, and, in the style of the
WWW '26 experiment, the share of distinct exact fingerprints that the matcher merges with another.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from typing import Any, Protocol

from nunchi_repro.canonical import sha256_hex

__all__ = [
    "AnalysisMatcher",
    "ExactMatcher",
    "LinkageReport",
    "Matcher",
    "VersionAgnosticMatcher",
    "evaluate",
    "exact_fingerprint",
]


def exact_fingerprint(payload: Mapping[str, Any]) -> str:
    """SHA-256 over every successful signal's raw value: the exact-hash baseline."""
    records = sorted(
        (s["id"], s["ctx"], s.get("raw")) for s in payload.get("signals", ()) if s.get("ok")
    )
    return sha256_hex([list(record) for record in records])


class Matcher(Protocol):
    name: str

    def unavailable(self) -> str | None: ...

    def keys(self, payloads: Sequence[Mapping[str, Any]]) -> list[str]: ...


class ExactMatcher:
    """Same browser if and only if every raw value is identical."""

    name = "exact"

    def unavailable(self) -> str | None:
        return None

    def keys(self, payloads: Sequence[Mapping[str, Any]]) -> list[str]:
        return [exact_fingerprint(payload) for payload in payloads]


_VERSION = re.compile(r"(?<=[/:v ])(\d+)(\.\d+)*")


class VersionAgnosticMatcher:
    """Exact matching with version numbers masked in strings: survives browser updates."""

    name = "version-agnostic"

    def unavailable(self) -> str | None:
        return None

    @staticmethod
    def _mask(value: Any) -> Any:
        if isinstance(value, str):
            return _VERSION.sub("#", value)
        if isinstance(value, list):
            return [VersionAgnosticMatcher._mask(item) for item in value]
        if isinstance(value, dict):
            return {key: VersionAgnosticMatcher._mask(item) for key, item in value.items()}
        return value

    def keys(self, payloads: Sequence[Mapping[str, Any]]) -> list[str]:
        return [
            exact_fingerprint({"signals": self._mask(list(payload.get("signals", ())))})
            for payload in payloads
        ]


class AnalysisMatcher:
    """The analysis package's L2 browser fingerprint (track W5) as the cluster key."""

    name = "analysis-browserfp"

    def unavailable(self) -> str | None:
        try:
            from nunchi_analysis.evidence import evidence_from_payloads  # noqa: F401
            from nunchi_analysis.recompute import recompute  # noqa: F401
        except ImportError:
            return "nunchi_analysis.recompute is not available (track W5)"
        return None

    def keys(self, payloads: Sequence[Mapping[str, Any]]) -> list[str]:
        from nunchi_analysis.evidence import evidence_from_payloads
        from nunchi_analysis.recompute import recompute

        keys = []
        for payload in payloads:
            derived = recompute(evidence_from_payloads([payload]))
            keys.append(str(derived.fingerprints["layers"]["browserFP"]["value"]))
        return keys


@dataclass(frozen=True)
class LinkageReport:
    matcher: str
    visits: int
    browsers: int
    clusters: int
    distinct_fingerprints: int
    precision: float
    recall: float
    false_merge_rate: float  # browsers sharing a key with another browser
    split_rate: float  # browsers whose visits got several keys
    fingerprint_merge_rate: float  # distinct exact fingerprints merged with another one

    def to_json(self) -> dict[str, Any]:
        out = asdict(self)
        return {
            "matcher": out.pop("matcher"),
            **{re.sub(r"_(\w)", lambda m: m[1].upper(), k): v for k, v in out.items()},
        }

    def render(self) -> str:
        return (
            f"{self.matcher}: {self.visits} visits of {self.browsers} browsers -> "
            f"{self.clusters} keys ({self.distinct_fingerprints} distinct exact fingerprints); "
            f"precision {self.precision:.4f}, recall {self.recall:.4f}, "
            f"false merges {self.false_merge_rate:.2%}, splits {self.split_rate:.2%}, "
            f"fingerprints merged {self.fingerprint_merge_rate:.2%}"
        )


def _pairs(count: int) -> int:
    return count * (count - 1) // 2


def evaluate(
    matcher: str, keys: Sequence[str], truth: Sequence[str], fingerprints: Sequence[str]
) -> LinkageReport:
    """Scores cluster ``keys`` against ``truth`` (browser per payload)."""
    if not len(keys) == len(truth) == len(fingerprints):
        raise ValueError("keys, truth and fingerprints need one entry per payload")
    by_cluster: dict[str, list[str]] = defaultdict(list)
    keys_of_browser: dict[str, set[str]] = defaultdict(set)
    prints_of_cluster: dict[str, set[str]] = defaultdict(set)
    for key, browser, fingerprint in zip(keys, truth, fingerprints, strict=True):
        by_cluster[key].append(browser)
        keys_of_browser[browser].add(key)
        prints_of_cluster[key].add(fingerprint)
    linked = sum(_pairs(len(members)) for members in by_cluster.values())
    true_links = 0
    for members in by_cluster.values():
        counts: dict[str, int] = defaultdict(int)
        for browser in members:
            counts[browser] += 1
        true_links += sum(_pairs(n) for n in counts.values())
    same_browser = sum(_pairs(n) for n in Counter(truth).values())
    merged = {b for members in by_cluster.values() if len(set(members)) > 1 for b in members}
    distinct = set(fingerprints)
    merged_prints = {
        fp for prints in prints_of_cluster.values() if len(prints) > 1 for fp in prints
    }
    browsers = len(keys_of_browser)
    return LinkageReport(
        matcher=matcher,
        visits=len(keys),
        browsers=browsers,
        clusters=len(by_cluster),
        distinct_fingerprints=len(distinct),
        precision=true_links / linked if linked else 1.0,
        recall=true_links / same_browser if same_browser else 1.0,
        false_merge_rate=len(merged) / browsers,
        split_rate=sum(1 for ks in keys_of_browser.values() if len(ks) > 1) / browsers,
        fingerprint_merge_rate=len(merged_prints) / len(distinct),
    )
