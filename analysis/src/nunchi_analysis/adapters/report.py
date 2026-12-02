"""The ``adapters[]`` section of the visitor report (W7 contract proposal, plan §5.8).

One list for the "service fingerprints on one screen" view, in this order: client libraries
(fidelity A), network fingerprints from the capture server (fidelity A), then the research models
(B, then C). Each entry::

    {"id", "target": {"service", "version", "license", "source"}, "fidelity": "A" | "B" | "C",
     "layer": "client" | "network" | "model", "value", "missing": [...], "components": {...},
     "notes": [...]}

- ``id`` is the algorithm id ``<name>-v<N>``, frozen once on ``main``; the reproduced library or
  vendor version is ``target.version``. Display code keys its texts on ``<name>``.
- Network entries copy the capture server's ``derived/network.json``: an adapter the deployment
  does not run (JA4T and JA4H while JA4+ is disabled) has no entry at all; an enabled adapter
  without a value is listed with ``value: null`` and a ``missing`` item.
- ``missing`` items: ``{"signal", "reason", "detail", "field"?, "component"?}`` where ``reason``
  uses the report vocabulary (``unsupported``, ``blocked``, ``consent``, ``unavailable``,
  ``error``) and ``detail`` keeps the adapter's precise reason.
- ``components`` keep small values; a value whose canonical JSON exceeds
  :data:`INLINE_LIMIT` bytes becomes ``{"$digest": <32 hex>, "bytes": n}``.
- Grade D (real vendor identifiers) does not exist in this package and never appears.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any, Final

from nunchi_analysis.adapters.base import Adapter, AdapterResult, Fidelity, Missing
from nunchi_analysis.adapters.evidence import RawEvidence
from nunchi_analysis.adapters.jsvalue import encode_js
from nunchi_analysis.adapters.normalize import canonical_bytes, digest

__all__ = [
    "INLINE_LIMIT",
    "NETWORK_ADAPTERS",
    "NetworkAdapter",
    "adapters_report",
    "report_entry",
    "report_reason",
]

INLINE_LIMIT: Final = 256
"""Largest canonical JSON size, in bytes, of a component value kept inline in the report."""


@dataclass(frozen=True, slots=True)
class NetworkAdapter:
    """A network fingerprint computed by the capture server (track W3)."""

    key: str
    """Key in ``derived/network.json`` (the registry ``derived`` name)."""
    signal: str
    service: str
    license: str | None
    source: str


NETWORK_ADAPTERS: Final = (
    NetworkAdapter("ja4", "net.tls.clienthello", "JA4 (TLS client)", "BSD-3-Clause",
                   "https://github.com/FoxIO-LLC/ja4"),
    NetworkAdapter("akamaiH2", "net.http2.frames", "Akamai HTTP/2 fingerprint", None,
                   "Passive Fingerprinting of HTTP/2 Clients (Akamai, Black Hat Europe 2017)"),
    NetworkAdapter("ja3", "net.tls.clienthello", "JA3", "BSD-3-Clause",
                   "https://github.com/salesforce/ja3"),
    NetworkAdapter("ja3n", "net.tls.clienthello", "JA3N (JA3 over sorted extensions)",
                   "BSD-3-Clause", "https://github.com/salesforce/ja3"),
    NetworkAdapter("peetprint", "net.tls.clienthello", "PeetPrint", None,
                   "https://github.com/pagpeter/TrackMe"),
    NetworkAdapter("p0f", "net.tcp.syn", "p0f v3 signature", None,
                   "https://lcamtuf.coredump.cx/p0f3/"),
    NetworkAdapter("ja4t", "net.tcp.syn", "JA4T (TCP client)", "FoxIO License 1.1",
                   "https://github.com/FoxIO-LLC/ja4"),
    NetworkAdapter("ja4h", "net.http.headers", "JA4H (HTTP client)", "FoxIO License 1.1",
                   "https://github.com/FoxIO-LLC/ja4"),
)  # fmt: skip

_LAYERS: Final = {
    Fidelity.EXACT: "client",
    Fidelity.MEASUREMENT_SET: "model",
    Fidelity.MATCHING_POLICY: "model",
}


def report_reason(reason: str) -> str:
    """Map an adapter's precise gap reason to the report vocabulary."""
    if reason in ("not-collected", "not-computed", "not-issued"):
        return "unavailable"
    if reason.startswith("skipped:"):
        why = reason.partition(":")[2]
        if why in ("consent", "permission"):
            return "consent"
        if why == "unsupported":
            return "unsupported"
        return "unavailable"
    return "error"


def _missing_item(item: Missing) -> dict[str, Any]:
    out: dict[str, Any] = {
        "signal": item.signal,
        "reason": report_reason(item.reason),
        "detail": item.reason,
    }
    if item.field is not None:
        out["field"] = item.field
    if item.component is not None:
        out["component"] = item.component
    return out


def _compact(adapter_id: str, components: Mapping[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for name, value in components.items():
        encoded = encode_js(value)
        size = len(canonical_bytes(encoded))
        out[name] = (
            encoded
            if size <= INLINE_LIMIT
            else {"$digest": digest(adapter_id, encoded), "bytes": size}
        )
    return out


def report_entry(result: AdapterResult) -> dict[str, Any]:
    """One ``adapters[]`` entry for a result computed by this package."""
    target = result.target
    return {
        "id": result.adapter,
        "target": {
            "service": target.service,
            "version": target.version,
            "license": target.license,
            "source": target.source,
        },
        "fidelity": result.fidelity.value,
        "layer": _LAYERS[result.fidelity],
        "value": result.value,
        "missing": [_missing_item(m) for m in result.missing],
        "components": _compact(result.adapter, result.components),
        "notes": list(result.notes),
    }


def _network_entries(network: Mapping[str, Any]) -> list[dict[str, Any]]:
    algorithms = network.get("algorithms", {}) if network else {}
    values = network.get("values", {}) if network else {}
    entries = []
    for adapter in NETWORK_ADAPTERS:
        algorithm = algorithms.get(adapter.key)
        if algorithm is None:
            continue
        value = values.get(adapter.key)
        missing = (
            []
            if value is not None
            else [
                {
                    "signal": adapter.signal,
                    "reason": report_reason("not-computed"),
                    "detail": "not-computed",
                }
            ]
        )
        entries.append(
            {
                "id": algorithm,
                "target": {
                    "service": adapter.service,
                    "version": algorithm,
                    "license": adapter.license,
                    "source": adapter.source,
                },
                "fidelity": Fidelity.EXACT.value,
                "layer": "network",
                "value": value,
                "missing": missing,
                "components": {},
                "notes": [],
            }
        )
    return entries


def adapters_report(
    evidence: RawEvidence, adapters: Iterable[Adapter] | None = None
) -> list[dict[str, Any]]:
    """The report's ``adapters[]``: client, network, then model entries."""
    if adapters is None:
        from nunchi_analysis.adapters.registry import ADAPTERS

        adapters = ADAPTERS
    results = [adapter.compute(evidence) for adapter in adapters]
    client = [report_entry(r) for r in results if r.fidelity is Fidelity.EXACT]
    models = [report_entry(r) for r in results if r.fidelity is not Fidelity.EXACT]
    models.sort(key=lambda entry: entry["fidelity"])
    return client + _network_entries(evidence.network) + models
