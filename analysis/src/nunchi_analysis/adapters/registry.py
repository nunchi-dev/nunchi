"""All adapters, and the signal -> adapter reverse index generated from their ``requires``.

The reverse index is the single source for "which adapters use this signal": it is never written
by hand. ``python -m nunchi_analysis.adapters requires --write`` refreshes ``requires.json`` next
to this module, and ``pnpm codegen`` then turns its ``usedBy`` into ``ADAPTERS_BY_SIGNAL`` in the
generated TypeScript, Go and Python signal constants (docs/proposals/W9-contract.md, section 3).
Tests fail when either the checked-in file or the generated Python constant is stale.
"""

from __future__ import annotations

import json
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from nunchi_analysis.adapters.base import Adapter
from nunchi_analysis.adapters.clientjs import ClientJS
from nunchi_analysis.adapters.fingerprintjs import FingerprintJS
from nunchi_analysis.adapters.matching import FingerprintProMatching
from nunchi_analysis.adapters.thumbmark import ThumbmarkJS
from nunchi_analysis.adapters.vendor_models import VENDOR_MODELS

__all__ = ["ADAPTERS", "REQUIRES_PATH", "get_adapter", "requires_document", "reverse_index"]

ADAPTERS: tuple[Adapter, ...] = (
    FingerprintJS(),
    ThumbmarkJS(),
    ClientJS(),
    *VENDOR_MODELS,
    FingerprintProMatching(),
)
REQUIRES_PATH = Path(__file__).with_name("requires.json")


def get_adapter(adapter_id: str) -> Adapter:
    for adapter in ADAPTERS:
        if adapter.id == adapter_id:
            return adapter
    raise KeyError(f"unknown adapter {adapter_id!r}")


def reverse_index(adapters: Iterable[Adapter] = ADAPTERS) -> dict[str, list[str]]:
    """Registry signal id -> ids of the adapters whose ``requires`` name it, both sorted."""
    index: dict[str, set[str]] = {}
    for adapter in adapters:
        for requirement in adapter.requires:
            index.setdefault(requirement.signal, set()).add(adapter.id)
    return {signal: sorted(ids) for signal, ids in sorted(index.items())}


def requires_document(adapters: Iterable[Adapter] = ADAPTERS) -> dict[str, Any]:
    """The generated ``requires.json``: every adapter's requirements and the reverse index.

    It holds no registry version, so that registry releases leave it unchanged; the code
    generator and the registry validator check its signal ids against the registry instead.
    """
    adapters = tuple(adapters)
    return {
        "generatedBy": "python -m nunchi_analysis.adapters requires --write",
        "adapters": [
            {
                "id": adapter.id,
                "target": {
                    "service": adapter.target.service,
                    "version": adapter.target.version,
                    "license": adapter.target.license,
                    "source": adapter.target.source,
                },
                "fidelity": adapter.fidelity.value,
                "requires": [
                    {
                        "signal": r.signal,
                        "fields": list(r.fields),
                        **({"when": r.when} if r.when else {}),
                    }
                    for r in adapter.requires
                ],
            }
            for adapter in adapters
        ],
        "usedBy": reverse_index(adapters),
    }


def render_requires(adapters: Iterable[Adapter] = ADAPTERS) -> str:
    """``requires.json`` text: indented objects, lists of scalars kept on one line."""
    return _render(requires_document(adapters), 0) + "\n"


def _render(value: Any, depth: int) -> str:
    pad = "  " * depth
    if isinstance(value, dict) and value:
        members = [f"{pad}  {json.dumps(k)}: {_render(v, depth + 1)}" for k, v in value.items()]
        return "{\n" + ",\n".join(members) + f"\n{pad}}}"
    if isinstance(value, list) and any(isinstance(v, dict | list) for v in value):
        items = [f"{pad}  {_render(v, depth + 1)}" for v in value]
        return "[\n" + ",\n".join(items) + f"\n{pad}]"
    return json.dumps(value, ensure_ascii=False)
