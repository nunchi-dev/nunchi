"""Service fingerprint adapters (plan §5.8).

An adapter turns stored raw evidence into the value a specific library, vendor or standard would
compute, with a fidelity grade:

- **A, exact**: FingerprintJS 5.3.0, ThumbmarkJS 1.13.0 and ClientJS 0.2.1, verified bit-for-bit
  against the real libraries (golden vectors);
- **B, measurement-set model**: exact hashes over the measurement sets research attributes to
  Fingerprint Pro, Signifyd, Akamai, HUMAN and Sift (upper bounds, never real vendor IDs);
- **C, matching-policy model**: Fingerprint Pro's observed visitor-matching behaviour.

Network fingerprints (JA3, JA4, Akamai HTTP/2, PeetPrint, p0f) are computed by the capture server.

Example::

    from nunchi_analysis.adapters import RawEvidence, adapters_report, compute_all

    evidence = RawEvidence.from_bundle("path/to/bundle")
    for result in compute_all(evidence):
        print(result.adapter, result.value, [m.signal for m in result.missing])
    report_section = adapters_report(evidence)  # the visitor report's adapters[]
    sealed = adapters_file(evidence, suite="derive-v1")  # derived/adapters.json bytes
"""

from __future__ import annotations

from nunchi_analysis.adapters.base import (
    Adapter,
    AdapterResult,
    Fidelity,
    Missing,
    Requirement,
    Target,
)
from nunchi_analysis.adapters.evidence import RawEvidence, SignalRecord
from nunchi_analysis.adapters.registry import ADAPTERS, get_adapter, reverse_index
from nunchi_analysis.adapters.report import (
    ADAPTERS_FILE,
    adapters_document,
    adapters_file,
    adapters_report,
)

__all__ = [
    "ADAPTERS",
    "ADAPTERS_FILE",
    "Adapter",
    "AdapterResult",
    "Fidelity",
    "Missing",
    "RawEvidence",
    "Requirement",
    "SignalRecord",
    "Target",
    "adapters_document",
    "adapters_file",
    "adapters_report",
    "compute_all",
    "get_adapter",
    "reverse_index",
]


def compute_all(evidence: RawEvidence) -> list[AdapterResult]:
    """Run every adapter on one session's evidence."""
    return [adapter.compute(evidence) for adapter in ADAPTERS]
