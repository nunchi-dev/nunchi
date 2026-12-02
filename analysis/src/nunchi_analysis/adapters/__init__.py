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

    from nunchi_analysis.adapters import RawEvidence, compute_all

    evidence = RawEvidence.from_payload(payload, blobs)
    for result in compute_all(evidence):
        print(result.adapter, result.value, [m.signal for m in result.missing])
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

__all__ = [
    "ADAPTERS",
    "Adapter",
    "AdapterResult",
    "Fidelity",
    "Missing",
    "RawEvidence",
    "Requirement",
    "SignalRecord",
    "Target",
    "compute_all",
    "get_adapter",
    "reverse_index",
]


def compute_all(evidence: RawEvidence) -> list[AdapterResult]:
    """Run every adapter on one session's evidence."""
    return [adapter.compute(evidence) for adapter in ADAPTERS]
