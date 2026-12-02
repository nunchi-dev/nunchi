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
    UNKNOWN_OS,
    GroupReport,
    PopulationReport,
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
)

__all__ = [
    "GREEDY_CURVE",
    "SMR",
    "SUBSAMPLE",
    "UNIQUENESS",
    "UNITS",
    "UNKNOWN_OS",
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
    "cohort_size_histogram",
    "cumulative_uniqueness",
    "population_report",
    "sample_indices",
    "sample_size_curve",
    "select_units",
    "shannon_entropy",
    "share_unique",
    "simpson_index",
    "single_measurement_removal",
    "surprisal",
    "unique_count",
    "uniqueness",
]
