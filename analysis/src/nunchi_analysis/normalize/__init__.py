"""Versioned normalization of raw signal records (public API, see analysis/docs/api.md).

Normalizers are pure functions registered under ids such as ``norm-env.screen-v1``. Signals
without a dedicated normalizer use ``norm-generic-v1``, which keeps the raw object as is and lets
canonical JSON fix key order and number formatting.
"""

from nunchi_analysis.normalize._registry import (
    GENERIC_NORMALIZER,
    NormalizedEvidence,
    NormalizedSignal,
    NormalizeFn,
    Normalizer,
    get_normalizer,
    normalize_evidence,
    normalize_raw,
    normalize_result,
    normalizer_algos,
    to_json_value,
)

__all__ = [
    "GENERIC_NORMALIZER",
    "NormalizeFn",
    "NormalizedEvidence",
    "NormalizedSignal",
    "Normalizer",
    "get_normalizer",
    "normalize_evidence",
    "normalize_raw",
    "normalize_result",
    "normalizer_algos",
    "to_json_value",
]
