"""Uniqueness metrics and the unit of counting (plan §5.6, docs/specs/dedup.md layer 5).

Formulas and conventions: analysis/docs/metrics.md.
"""

from nunchi_analysis.metrics.measurements import (
    GREEDY_CURVE,
    SMR,
    CurveStep,
    SmrValue,
    cumulative_uniqueness,
    single_measurement_removal,
    unique_count,
)
from nunchi_analysis.metrics.report import (
    OS_FAMILIES,
    OTHER_OS,
    GroupReport,
    PopulationReport,
    os_family,
    population_report,
)
from nunchi_analysis.metrics.sampling import (
    SUBSAMPLE,
    SampleSizePoint,
    SplitMix64,
    sample_indices,
    sample_size_curve,
)
from nunchi_analysis.metrics.uniqueness import (
    UNIQUENESS,
    UNIQUENESS_V2,
    UniquenessStats,
    cohort_size_histogram,
    shannon_entropy,
    share_unique,
    simpson_index,
    surprisal,
    uniqueness,
)
from nunchi_analysis.metrics.units import (
    UNITS,
    Observation,
    SelectedUnit,
    UnitSelection,
    select_units,
    stored_ids_from_audit,
)
from nunchi_analysis.metrics.visitor import (
    VISITOR_UNIQUENESS,
    VisitorUniqueness,
    visitor_uniqueness,
)

__all__ = [
    "GREEDY_CURVE",
    "OS_FAMILIES",
    "OTHER_OS",
    "SMR",
    "SUBSAMPLE",
    "UNIQUENESS",
    "UNIQUENESS_V2",
    "UNITS",
    "VISITOR_UNIQUENESS",
    "CurveStep",
    "GroupReport",
    "Observation",
    "PopulationReport",
    "SampleSizePoint",
    "SelectedUnit",
    "SmrValue",
    "SplitMix64",
    "UniquenessStats",
    "UnitSelection",
    "VisitorUniqueness",
    "cohort_size_histogram",
    "cumulative_uniqueness",
    "os_family",
    "population_report",
    "sample_indices",
    "sample_size_curve",
    "select_units",
    "shannon_entropy",
    "share_unique",
    "simpson_index",
    "single_measurement_removal",
    "stored_ids_from_audit",
    "surprisal",
    "unique_count",
    "uniqueness",
    "visitor_uniqueness",
]
