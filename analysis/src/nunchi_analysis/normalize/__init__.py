"""Versioned normalization of raw signal records (public API, see analysis/docs/api.md).

Normalizers are pure functions registered under ids such as ``norm-env.screen-v1``. Signals
without a dedicated normalizer use ``norm-generic-v1``, which keeps the raw object as is and lets
canonical JSON fix key order and number formatting.
"""

from nunchi_analysis.normalize import signals as _signals  # registers the per-signal normalizers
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
from nunchi_analysis.normalize.shapes import (
    BASE_FONTS,
    FontProbe,
    WebglIdentity,
    detected_fonts,
    font_probe,
    webgl_identity,
)
from nunchi_analysis.normalize.useragent import (
    UA_PARSE,
    UA_PARSE_CHARS,
    UA_PARSE_V2,
    UserAgent,
    parse_user_agent,
)
from nunchi_analysis.normalize.values import (
    GPU_VENDOR,
    GPU_VENDOR_V2,
    GREASE_PLACEHOLDER,
    gpu_backend,
    gpu_vendor,
    initial_ttl,
    is_grease,
    normalize_grease,
    round_decimal,
    snap_refresh_rate,
    sorted_strings,
    split_version,
    utf16_key,
)

del _signals

__all__ = [
    "BASE_FONTS",
    "GENERIC_NORMALIZER",
    "GPU_VENDOR",
    "GPU_VENDOR_V2",
    "GREASE_PLACEHOLDER",
    "UA_PARSE",
    "UA_PARSE_CHARS",
    "UA_PARSE_V2",
    "FontProbe",
    "NormalizeFn",
    "NormalizedEvidence",
    "NormalizedSignal",
    "Normalizer",
    "UserAgent",
    "WebglIdentity",
    "detected_fonts",
    "font_probe",
    "get_normalizer",
    "gpu_backend",
    "gpu_vendor",
    "initial_ttl",
    "is_grease",
    "normalize_evidence",
    "normalize_grease",
    "normalize_raw",
    "normalize_result",
    "normalizer_algos",
    "parse_user_agent",
    "round_decimal",
    "snap_refresh_rate",
    "sorted_strings",
    "split_version",
    "to_json_value",
    "utf16_key",
    "webgl_identity",
]
