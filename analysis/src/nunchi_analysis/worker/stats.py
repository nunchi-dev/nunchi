"""The report statistics of the operators' dashboard (``schemas/report-stats.schema.json``).

One document per identifier layer, over the browser instances of a 30-day window
(docs/specs/demo-api.md, "GET /v1/stats"). Every figure is of ``MIN_COUNT`` browsers at least: a
value that fewer share is counted in ``otherCount`` only, and a row that rests on fewer is left
out. Automation is left out of all of them (analysis/docs/metrics.md).
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterator, Mapping, Sequence
from datetime import UTC, datetime
from typing import Any, Final

from nunchi_analysis.canonical import canonical_bytes
from nunchi_analysis.contract.signals_gen import REGISTRY_VERSION
from nunchi_analysis.metrics import (
    SMR,
    UNIQUENESS_V2,
    UNITS,
    single_measurement_removal,
    uniqueness,
)
from nunchi_analysis.versioning import LATEST_SUITE, get_suite
from nunchi_analysis.worker.population import (
    FAILED,
    MIN_COUNT,
    MISSING,
    RULES,
    Population,
    Row,
    fingerprint_column,
    part_column,
    signal_column,
)
from nunchi_analysis.worker.result import FINGERPRINTS, PARTS_OF, RECORDED_SIGNALS

__all__ = ["LABELS", "report_statistics"]

LABELS: Final = "stats-label-v1"
"""What ``topValues[].label`` is: the first 12 hex digits of the value's L1 hash. The index holds
no raw value that a readable label could be made of."""
_LABEL_DIGITS: Final = 12
_TOP_MAX: Final = 50


def _share(value: float | None) -> float:
    return 0.0 if value is None else value


def _cohorts(population: Population) -> list[tuple[str, list[Row]]]:
    """The cohorts that are large enough to report."""
    found = [item for item in population.cohorts.items() if len(item[1]) >= MIN_COUNT]
    return sorted(found, key=lambda item: (-len(item[1]), item[0]))


def _signal_row(system: str, rows: Sequence[Row], signal_id: str) -> dict[str, Any] | None:
    """A signal's figures in a cohort, but for ``smr``."""
    column = signal_column(signal_id)
    tried = [value for row in rows if (value := row.value(column)) != MISSING]
    values = [value for value in tried if value != FAILED]
    if len(values) < MIN_COUNT:
        return None
    stats = uniqueness(values)
    frequent = [(n, value.hex()) for value, n in Counter(values).items() if n >= MIN_COUNT]
    top = sorted(frequent, key=lambda item: (-item[0], item[1]))[:_TOP_MAX]
    return {
        "distinctValues": stats.distinct,
        "entropyBits": stats.entropy_bits,
        "os": system,
        "otherCount": len(values) - sum(n for n, _ in top),
        "sampleSize": len(values),
        "shareUnique": _share(stats.share_unique),
        "simpson": _share(stats.simpson),
        "successRate": len(values) / len(tried),
        "topValues": [{"count": n, "label": value[:_LABEL_DIGITS]} for n, value in top],
    }


def _removal(rows: Sequence[Row], fingerprint: str) -> dict[str, float | None]:
    """Per signal of the fingerprint, its single-measurement removal in a cohort."""
    signals = PARTS_OF[fingerprint]
    records = [{s: row.value(part_column(fingerprint, s)) for s in signals} for row in rows]
    removed = single_measurement_removal(records, signals)
    return {signal_id: removed[signal_id].smr for signal_id in signals}


def _rule_rows(system: str, rows: Sequence[Row]) -> Iterator[tuple[str, dict[str, Any]]]:
    for index, rule in enumerate(RULES):
        statuses = Counter(row.status(index) for row in rows)
        evaluated = len(rows) - statuses["skipped"]
        if evaluated >= MIN_COUNT:
            yield (
                rule.id,
                {
                    "evaluated": evaluated,
                    "hits": statuses["hit"],
                    "os": system,
                    "sampleSize": len(rows),
                },
            )


def report_statistics(population: Population, about: Mapping[str, str]) -> list[bytes]:
    """The statistics of each identifier layer, as canonical JSON. ``about`` is the dataset's
    label and origin."""
    cohorts = _cohorts(population)
    signals: dict[str, list[dict[str, Any]]] = {}
    for signal_id in RECORDED_SIGNALS:
        rows = [_signal_row(system, members, signal_id) for system, members in cohorts]
        signals[signal_id] = [row for row in rows if row is not None]
    rules: dict[str, list[dict[str, Any]]] = {}
    for system, members in cohorts:
        for rule_id, row in _rule_rows(system, members):
            rules.setdefault(rule_id, []).append(row)
    now = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    layers = get_suite(LATEST_SUITE).layers
    documents: list[bytes] = []
    for fingerprint in FINGERPRINTS:
        removal = {system: _removal(members, fingerprint) for system, members in cohorts}
        figures = [
            (system, population.figures(system, fingerprint_column(fingerprint)))
            for system, _ in cohorts
        ]
        document = {
            "algorithms": {
                "fingerprint": layers[fingerprint],
                "labels": LABELS,
                "smr": SMR,
                "uniqueness": UNIQUENESS_V2,
                "units": UNITS,
            },
            "cohorts": [
                {
                    "entropyBits": stats.entropy_bits,
                    "os": system,
                    "sampleSize": stats.sample_size,
                    "shareUnique": _share(stats.share_unique),
                    "simpson": _share(stats.simpson),
                }
                for system, stats in figures
            ],
            "dataset": dict(about),
            "fingerprint": {"algorithm": layers[fingerprint], "id": fingerprint},
            "generatedAt": now,
            "minCount": MIN_COUNT,
            "registryVersion": REGISTRY_VERSION,
            "rules": [
                {"byOs": rules[rule.id], "ruleId": rule.id, "severity": rule.severity}
                for rule in RULES
                if rule.id in rules
            ],
            "signals": [
                {
                    "byOs": [{**row, "smr": removal[row["os"]].get(signal_id)} for row in rows],
                    "signal": signal_id,
                }
                for signal_id, rows in signals.items()
                if rows
            ],
            "source": "live",
            "statsVersion": 1,
            "unit": population.selection.unit,
            "window": population.window,
        }
        documents.append(canonical_bytes(document) + b"\n")
    return documents
