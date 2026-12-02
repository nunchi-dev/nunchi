"""The raw evidence of one session, as the derivations see it.

``Evidence`` is built from an evidence bundle on disk (``load_bundle``) or from collect payloads
in memory (``evidence_from_payloads``). It holds raw records exactly as stored; every derived value
in this package is a pure function of an ``Evidence`` and an algorithm suite.

Bundle files read (docs/specs/evidence-bundle.md):

- ``manifest.json``: parsed with the contract model when present;
- ``client/signals.jsonl``: one ``SignalResult`` per line;
- ``network/signals.jsonl``: server-side signal records (``ctx: server``), when present;
- ``derived/network.json``: network adapter outputs computed by the capture server (JA4, Akamai
  HTTP/2, JA4T, JA4H), when present. They are inputs to the network layer (L4).

The last two files are proposed in docs/proposals/W5-contract.md and optional here.

A signal can appear several times: once per execution context (``window``, ``worker``…) and again
in later segments of the same bundle (``delta`` payloads). For each ``(id, ctx)`` the last record
in file order wins, because segments are appended in the order ingest accepted them.
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import Any, Final

from nunchi_analysis.contract import (
    BundleManifest,
    CollectPayload,
    ContractError,
    SignalResult,
)

__all__ = [
    "CONTEXT_PREFERENCE",
    "BundleFormatError",
    "Evidence",
    "evidence_from_payloads",
    "load_bundle",
    "read_json",
]

CONTEXT_PREFERENCE: Final = ("window", "server", "worker", "serviceworker", "iframe", "css")
"""Order in which ``Evidence.primary`` picks a context when a signal ran in several."""


class BundleFormatError(ContractError):
    """Raised when a bundle file is missing, unreadable or malformed."""


def _reject_constant(name: str) -> Any:
    raise ValueError(f"non-standard JSON constant {name}")


def read_json(text: str | bytes) -> Any:
    """Strict JSON parsing: ``NaN`` and ``Infinity`` are rejected like any other invalid token."""
    return json.loads(text, parse_constant=_reject_constant)


def _context_rank(ctx: str) -> int:
    try:
        return CONTEXT_PREFERENCE.index(ctx)
    except ValueError:
        return len(CONTEXT_PREFERENCE)


@dataclass(frozen=True, slots=True)
class Evidence:
    """Raw records of one session.

    ``signals`` keeps every record in arrival order. ``network`` maps network adapter names
    (``ja4``, ``akamaiH2``, ``ja4t``, ``ja4h``…) to the values the capture server computed.
    """

    session_id: str
    signals: tuple[SignalResult, ...] = ()
    network: Mapping[str, Any] = field(default_factory=dict)
    manifest: BundleManifest | None = None
    _latest: Mapping[str, Mapping[str, SignalResult]] = field(
        init=False, repr=False, compare=False, hash=False
    )

    def __post_init__(self) -> None:
        object.__setattr__(self, "signals", tuple(self.signals))
        object.__setattr__(self, "network", MappingProxyType(dict(self.network)))
        latest: dict[str, dict[str, SignalResult]] = {}
        for record in self.signals:
            latest.setdefault(record.id, {})[record.ctx] = record
        object.__setattr__(
            self,
            "_latest",
            MappingProxyType(
                {
                    signal_id: MappingProxyType(
                        dict(sorted(by_ctx.items(), key=lambda item: _context_rank(item[0])))
                    )
                    for signal_id, by_ctx in sorted(latest.items())
                }
            ),
        )

    def signal_ids(self) -> tuple[str, ...]:
        """Ids with at least one record, sorted."""
        return tuple(self._latest)

    def records(self, signal_id: str) -> Mapping[str, SignalResult]:
        """The latest record per execution context, in ``CONTEXT_PREFERENCE`` order."""
        return self._latest.get(signal_id, MappingProxyType({}))

    def primary(self, signal_id: str) -> SignalResult | None:
        """The record analysis uses for fingerprints: the first context in preference order."""
        for record in self.records(signal_id).values():
            return record
        return None

    def raw(self, signal_id: str, ctx: str | None = None) -> Any:
        """Raw value of a successful record (``None`` when absent or failed)."""
        record = self.primary(signal_id) if ctx is None else self.records(signal_id).get(ctx)
        if record is None or not record.ok:
            return None
        return record.raw


def evidence_from_payloads(
    payloads: Iterable[CollectPayload | Mapping[str, Any]],
    *,
    session_id: str | None = None,
    server_signals: Iterable[SignalResult | Mapping[str, Any]] = (),
    network: Mapping[str, Any] | None = None,
    manifest: BundleManifest | None = None,
) -> Evidence:
    """Build evidence from collect payloads (in ingest order) and server-side records."""
    parsed = [p if isinstance(p, CollectPayload) else CollectPayload.from_dict(p) for p in payloads]
    sids = {payload.sid for payload in parsed}
    if len(sids) > 1:
        raise ContractError(f"payloads from several sessions: {sorted(sids)}")
    sid = session_id or (manifest.session_id if manifest else None) or next(iter(sids), None)
    if sid is None:
        raise ContractError("session_id is required when no payload is given")
    records: list[SignalResult] = [signal for payload in parsed for signal in payload.signals]
    records.extend(
        s if isinstance(s, SignalResult) else SignalResult.from_dict(s) for s in server_signals
    )
    return Evidence(
        session_id=sid,
        signals=tuple(records),
        network=dict(network or {}),
        manifest=manifest,
    )


def _read_jsonl(path: Path) -> list[SignalResult]:
    records: list[SignalResult] = []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    for number, line in enumerate(lines, start=1):
        if not line.strip():
            continue
        try:
            data = read_json(line)
            if not isinstance(data, dict):
                raise ContractError("a line must hold one JSON object")
            records.append(SignalResult.from_dict(data))
        except (ValueError, ContractError) as error:
            raise BundleFormatError(f"{path}:{number}: {error}") from error
    return records


def _read_object(path: Path) -> dict[str, Any]:
    try:
        data = read_json(path.read_bytes())
    except (OSError, ValueError) as error:
        raise BundleFormatError(f"cannot read {path}: {error}") from error
    if not isinstance(data, dict):
        raise BundleFormatError(f"{path} must hold a JSON object")
    return data


def load_bundle(path: str | os.PathLike[str]) -> Evidence:
    """Load an evidence bundle stored as a directory.

    Archived bundles (``.tar.zst``) must be extracted first: the Python standard library before
    3.14 cannot read Zstandard.
    """
    root = Path(path)
    if not root.is_dir():
        raise BundleFormatError(f"{root} is not a bundle directory")
    manifest = None
    if (root / "manifest.json").is_file():
        try:
            manifest = BundleManifest.from_dict(_read_object(root / "manifest.json"))
        except ContractError as error:
            raise BundleFormatError(f"{root / 'manifest.json'}: {error}") from error
    client = root / "client" / "signals.jsonl"
    if not client.is_file():
        raise BundleFormatError(f"{client} is missing")
    records = _read_jsonl(client)
    server = root / "network" / "signals.jsonl"
    if server.is_file():
        records.extend(_read_jsonl(server))
    network: dict[str, Any] = {}
    network_file = root / "derived" / "network.json"
    if network_file.is_file():
        values = _read_object(network_file).get("values", {})
        if not isinstance(values, dict):
            raise BundleFormatError(f"{network_file}: 'values' must be an object")
        network = values
    session_id = manifest.session_id if manifest is not None else root.name
    return Evidence(
        session_id=session_id, signals=tuple(records), network=network, manifest=manifest
    )
