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
  ``error``) and ``detail`` keeps the adapter's precise reason. Their text is well-formed: a
  ``field`` that names client data (a blob reference, a WebGL extension name) writes a lone
  surrogate as a ``JSON.stringify`` escape (backslash, ``u``, four hex digits), so the document
  stays I-JSON (:class:`~nunchi_analysis.adapters.base.Missing`).
- ``components`` keep small values; a value whose canonical JSON exceeds
  :data:`INLINE_LIMIT` bytes becomes ``{"$digest": <32 hex>, "bytes": n}``.
- Grade D (real vendor identifiers) does not exist in this package and never appears.

The analysis pipeline seals the client and model entries as ``derived/adapters.json``
(:func:`adapters_document`, :func:`adapters_file`); the capture server adds the network entries
from ``derived/network.json`` when it builds the report (track W3, nunchi-dev/nunchi#11).
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any, Final

from nunchi_analysis.adapters.base import Adapter, AdapterResult, Fidelity, Missing
from nunchi_analysis.adapters.evidence import RawEvidence
from nunchi_analysis.adapters.jsvalue import encode_js
from nunchi_analysis.adapters.normalize import CANONICAL_JSON, canonical_bytes, digest
from nunchi_analysis.versioning import adapter_slot

__all__ = [
    "ADAPTERS_FILE",
    "DERIVED_VERSION",
    "INLINE_LIMIT",
    "NETWORK_ADAPTERS",
    "NetworkAdapter",
    "adapter_entries",
    "adapters_document",
    "adapters_file",
    "adapters_report",
    "report_entry",
    "report_reason",
]

INLINE_LIMIT: Final = 256
"""Largest canonical JSON size, in bytes, of a component value kept inline in the report."""

ADAPTERS_FILE: Final = "derived/adapters.json"
"""Bundle path of the sealed client and model entries."""

DERIVED_VERSION: Final = 1
"""``derivedVersion`` of the document, as in W5's ``derived/`` documents."""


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
    NetworkAdapter("ja4h", "net.http.headers", "JA4H sections a to c (HTTP client)",
                   "FoxIO License 1.1", "https://github.com/FoxIO-LLC/ja4"),
)  # fmt: skip

_LAYERS: Final = {
    Fidelity.EXACT: "client",
    Fidelity.MEASUREMENT_SET: "model",
    Fidelity.MATCHING_POLICY: "model",
}


def report_reason(reason: str) -> str:
    """Map an adapter's precise gap reason to the report vocabulary."""
    if reason in ("not-collected", "not-computed", "not-issued") or reason.startswith(
        "raw-version:"
    ):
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


def adapter_entries(
    evidence: RawEvidence, adapters: Iterable[Adapter] | None = None
) -> list[dict[str, Any]]:
    """The entries this package computes: client, then model entries (B before C)."""
    if adapters is None:
        from nunchi_analysis.adapters.registry import ADAPTERS

        adapters = ADAPTERS
    entries = [_entry(adapter, evidence) for adapter in adapters]
    client = [entry for entry in entries if entry["fidelity"] == Fidelity.EXACT.value]
    models = [entry for entry in entries if entry["fidelity"] != Fidelity.EXACT.value]
    models.sort(key=lambda entry: entry["fidelity"])
    return client + models


def _entry(adapter: Adapter, evidence: RawEvidence) -> dict[str, Any]:
    """The adapter's entry. A value past recursion or a number's range, past every check, costs that
    adapter its value and not the session its analysis. A lack of memory is raised: it depends on
    the machine, so a gap in its place would seal a document that another machine cannot rebuild."""
    try:
        return report_entry(adapter.compute(evidence))
    except (RecursionError, OverflowError):
        return report_entry(adapter.exhausted())


def adapters_report(
    evidence: RawEvidence, adapters: Iterable[Adapter] | None = None
) -> list[dict[str, Any]]:
    """The report's ``adapters[]``: client, network, then model entries."""
    entries = adapter_entries(evidence, adapters)
    client = [entry for entry in entries if entry["layer"] == "client"]
    models = [entry for entry in entries if entry["layer"] == "model"]
    return client + _network_entries(evidence.network) + models


def adapters_document(
    evidence: RawEvidence,
    *,
    suite: str,
    session_id: str | None = None,
    adapters: Iterable[Adapter] | None = None,
) -> dict[str, Any]:
    """The sealed ``derived/adapters.json`` document.

    ``{adapters, algorithms, derivedVersion, sessionId, suite}``: ``adapters`` holds the client
    and model entries in report order (no network entries); ``algorithms`` maps
    ``canonical`` and each adapter's camelCase name to the algorithm id; ``suite`` is the
    analysis suite the worker ran (W5's, for example ``derive-v1``), the same in every document
    of one upload; ``sessionId`` is the bundle's.
    """
    sid = session_id if session_id is not None else evidence.session_id
    if sid is None:
        raise ValueError("adapters_document needs the bundle's sessionId")
    if not suite:
        raise ValueError("adapters_document needs the analysis suite name")
    entries = adapter_entries(evidence, adapters)
    algorithms = {"canonical": CANONICAL_JSON}
    algorithms.update((adapter_slot(entry["id"]), entry["id"]) for entry in entries)
    return {
        "adapters": entries,
        "algorithms": dict(sorted(algorithms.items())),
        "derivedVersion": DERIVED_VERSION,
        "sessionId": sid,
        "suite": suite,
    }


def adapters_file(
    evidence: RawEvidence,
    *,
    suite: str,
    session_id: str | None = None,
    adapters: Iterable[Adapter] | None = None,
) -> bytes:
    """``derived/adapters.json`` as stored: canonical JSON followed by one line feed."""
    document = adapters_document(evidence, suite=suite, session_id=session_id, adapters=adapters)
    return canonical_bytes(document) + b"\n"
