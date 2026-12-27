"""The CreepJS port (docs/adapters/creepjs.md), built in stages.

Stage 2 brings :mod:`.assemble`: the stable fingerprint ``creep`` that CreepJS builds from its loose
fingerprint ``fp``, and the FP ID it shows. The adapter ``creepjs-v1`` comes in stage 6.
"""

from __future__ import annotations

from nunchi_analysis.adapters.creepjs.assemble import (
    BRAVE_BLOCKED_WEBGL_PARAMETERS,
    FORCE_RENEW,
    LOWER_ENTROPY_FLAGS,
    Verdicts,
    assemble,
    fp_id,
)

__all__ = [
    "BRAVE_BLOCKED_WEBGL_PARAMETERS",
    "FORCE_RENEW",
    "LOWER_ENTROPY_FLAGS",
    "Verdicts",
    "assemble",
    "fp_id",
]
